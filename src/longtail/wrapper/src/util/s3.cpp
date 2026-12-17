#include "s3.h"
#include "token-refresh.h"
#include "upload-queue.h"
#include "upload-status.h"

#include <curl/curl.h>
#include <errno.h>
#include <inttypes.h>
#include <longtail.h>
#include <longtail_platform.h>
#include <string.h>

#include <chrono>
#include <iostream>
#include <map>
#include <string>
#include <thread>

struct S3StorageAPI_OpenFile {
  char* m_Path;
  std::string m_WriteBuffer;
  int m_IsWriteMode;
};

// ============================================================================
// libcurl helpers for S3-compatible stores (R2, MinIO, AWS, Spaces) via SigV4
// ============================================================================

struct CurlResponse {
  long status_code;
  std::string body;
  std::map<std::string, std::string> headers;
  std::string error;
};

struct S3UploadData {
  const void* data;
  size_t size;
  size_t pos;
};

static size_t S3ReadCallback(char* buffer, size_t size, size_t nitems, void* userp) {
  struct S3UploadData* upload = static_cast<struct S3UploadData*>(userp);
  size_t remaining = upload->size - upload->pos;
  size_t copy = (size * nitems < remaining) ? size * nitems : remaining;
  if (copy > 0) {
    memcpy(buffer, static_cast<const char*>(upload->data) + upload->pos, copy);
    upload->pos += copy;
  }
  return copy;
}

static size_t S3WriteCallback(void* contents, size_t size, size_t nmemb, void* userp) {
  size_t realsize = size * nmemb;
  std::string* str = static_cast<std::string*>(userp);
  str->append(static_cast<char*>(contents), realsize);
  return realsize;
}

static size_t S3HeaderCallback(char* buffer, size_t size, size_t nitems, void* userdata) {
  size_t realsize = size * nitems;
  std::map<std::string, std::string>* headers = static_cast<std::map<std::string, std::string>*>(userdata);

  std::string header(buffer, realsize);
  size_t colonPos = header.find(':');
  if (colonPos != std::string::npos) {
    std::string key = header.substr(0, colonPos);
    std::string value = header.substr(colonPos + 1);
    while (!value.empty() && (value[0] == ' ' || value[0] == '\t')) value.erase(0, 1);
    while (!value.empty() && (value.back() == '\r' || value.back() == '\n' || value.back() == ' ')) value.pop_back();
    // Lowercase the key for consistent lookup
    for (auto& c : key) c = (char)tolower((unsigned char)c);
    (*headers)[key] = value;
  }
  return realsize;
}

// Thread-local curl handle for TCP connection reuse across requests.
// curl_easy_reset keeps the connection pool alive while clearing options.
struct ThreadCurlHandle {
  CURL* handle;
  ThreadCurlHandle() : handle(nullptr) {}
  ~ThreadCurlHandle() { if (handle) { curl_easy_cleanup(handle); handle = nullptr; } }
};
static thread_local ThreadCurlHandle tls_curl;

static CURL* GetCurlHandle() {
  if (!tls_curl.handle) {
    tls_curl.handle = curl_easy_init();
  } else {
    curl_easy_reset(tls_curl.handle);
  }
  if (tls_curl.handle) {
    curl_easy_setopt(tls_curl.handle, CURLOPT_TCP_KEEPALIVE, 1L);
    curl_easy_setopt(tls_curl.handle, CURLOPT_TCP_KEEPIDLE, 30L);
    curl_easy_setopt(tls_curl.handle, CURLOPT_TCP_KEEPINTVL, 15L);
  }
  return tls_curl.handle;
}

// Configure curl handle with AWS SigV4 auth. The region matters for SigV4:
// R2 uses "auto", AWS/Spaces need their real region, MinIO/SeaweedFS are lenient.
static void S3SetupAuth(CURL* curl, struct curl_slist** headers,
                        const std::string& region,
                        const std::string& accessKeyId,
                        const std::string& secretAccessKey,
                        const std::string& sessionToken) {
  // Use libcurl's built-in AWS SigV4 signing (available since curl 7.75)
  std::string sigv4 = "aws:amz:" + (region.empty() ? "auto" : region) + ":s3";
  curl_easy_setopt(curl, CURLOPT_AWS_SIGV4, sigv4.c_str());

  // Set credentials
  std::string userpwd = accessKeyId + ":" + secretAccessKey;
  curl_easy_setopt(curl, CURLOPT_USERPWD, userpwd.c_str());

  // Set session token header if present
  if (!sessionToken.empty()) {
    std::string tokenHeader = "x-amz-security-token: " + sessionToken;
    *headers = curl_slist_append(*headers, tokenHeader.c_str());
  }
}

// Check if S3/STS credentials need refreshing. If so, requests new ones from
// the JS polling thread and updates the storage API's credential pointers.
// Old credential strings are intentionally leaked (a few hundred bytes per
// refresh) to avoid use-after-free in concurrent worker threads.
static int S3_RefreshCredentialsIfNeeded(S3StorageAPI* api) {
  if (!api->m_Handle) return 0;
  int err = EnsureTokenFresh(api->m_Handle);
  if (err) return err;
  if (api->m_Handle->refreshedS3AccessKeyId[0] != '\0') {
    api->m_AccessKeyId = strdup(api->m_Handle->refreshedS3AccessKeyId);
    api->m_Handle->refreshedS3AccessKeyId[0] = '\0';
    api->m_SecretAccessKey = strdup(api->m_Handle->refreshedS3SecretAccessKey);
    api->m_Handle->refreshedS3SecretAccessKey[0] = '\0';
    api->m_SessionToken = strdup(api->m_Handle->refreshedS3SessionToken);
    api->m_Handle->refreshedS3SessionToken[0] = '\0';
  }
  return 0;
}

// Build the full URL for an object in the S3 bucket
// endpoint: "https://{accountId}.r2.cloudflarestorage.com"
// bucket: "checkpoint-{repoId}"
// key: the object path (with leading slash stripped)
static std::string S3BuildUrl(const std::string& endpoint, const std::string& bucket, const std::string& path) {
  // Strip leading slash from path to form the S3 key
  std::string key = path;
  while (!key.empty() && key[0] == '/') {
    key.erase(0, 1);
  }

  // URL: endpoint/bucket/key
  return endpoint + "/" + bucket + "/" + key;
}

// HTTP HEAD request with SigV4 auth
static CurlResponse S3HttpHead(const std::string& url,
                               const std::string& region,
                               const std::string& accessKeyId,
                               const std::string& secretAccessKey,
                               const std::string& sessionToken) {
  struct Longtail_LogContextFmt_Private* ctx = 0;
  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3HttpHead: url=%s", url.c_str())
  CurlResponse response;
  response.status_code = 0;

  CURL* curl = GetCurlHandle();
  if (!curl) {
    response.error = "Failed to get curl handle";
    return response;
  }

  struct curl_slist* headers = nullptr;
  S3SetupAuth(curl, &headers, region, accessKeyId, secretAccessKey, sessionToken);

  curl_easy_setopt(curl, CURLOPT_URL, url.c_str());
  curl_easy_setopt(curl, CURLOPT_NOBODY, 1L);
  curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
  curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, S3HeaderCallback);
  curl_easy_setopt(curl, CURLOPT_HEADERDATA, &response.headers);
  curl_easy_setopt(curl, CURLOPT_TIMEOUT, 30L);
  curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L);
  curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);

  CURLcode res = curl_easy_perform(curl);
  if (res != CURLE_OK) {
    response.error = curl_easy_strerror(res);
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3HttpHead curl error: %s (url: %s)", response.error.c_str(), url.c_str())
  } else {
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &response.status_code);
    if (response.status_code < 200 || response.status_code >= 300) {
      LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3HttpHead HTTP %ld (url: %s)", response.status_code, url.c_str())
    }
  }

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3HttpHead: status=%ld, error=%s", response.status_code, response.error.c_str())
  curl_slist_free_all(headers);

  return response;
}

// HTTP GET request with SigV4 auth
static CurlResponse S3HttpGet(const std::string& url,
                              const std::string& region,
                              const std::string& accessKeyId,
                              const std::string& secretAccessKey,
                              const std::string& sessionToken) {
  struct Longtail_LogContextFmt_Private* ctx = 0;
  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3HttpGet: url=%s", url.c_str())
  CurlResponse response;
  response.status_code = 0;

  CURL* curl = GetCurlHandle();
  if (!curl) {
    response.error = "Failed to get curl handle";
    return response;
  }

  struct curl_slist* headers = nullptr;
  S3SetupAuth(curl, &headers, region, accessKeyId, secretAccessKey, sessionToken);

  curl_easy_setopt(curl, CURLOPT_URL, url.c_str());
  curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
  curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, S3WriteCallback);
  curl_easy_setopt(curl, CURLOPT_WRITEDATA, &response.body);
  curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, S3HeaderCallback);
  curl_easy_setopt(curl, CURLOPT_HEADERDATA, &response.headers);
  curl_easy_setopt(curl, CURLOPT_TIMEOUT, 300L);
  curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L);
  curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);

  CURLcode res = curl_easy_perform(curl);
  if (res != CURLE_OK) {
    response.error = curl_easy_strerror(res);
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3HttpGet curl error: %s (url: %s)", response.error.c_str(), url.c_str())
  } else {
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &response.status_code);
    if (response.status_code < 200 || response.status_code >= 300) {
      LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3HttpGet HTTP %ld (url: %s, body: %s)", response.status_code, url.c_str(), response.body.c_str())
    }
  }

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3HttpGet: status=%ld, body_size=%zu, error=%s", response.status_code, response.body.size(), response.error.c_str())
  curl_slist_free_all(headers);

  return response;
}

// HTTP PUT request with body data and SigV4 auth
static CurlResponse S3HttpPut(const std::string& url,
                              const std::string& region,
                              const std::string& accessKeyId,
                              const std::string& secretAccessKey,
                              const std::string& sessionToken,
                              const void* data,
                              size_t dataSize) {
  struct Longtail_LogContextFmt_Private* ctx = 0;
  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3HttpPut: url=%s, dataSize=%zu", url.c_str(), dataSize)
  CurlResponse response;
  response.status_code = 0;

  CURL* curl = GetCurlHandle();
  if (!curl) {
    response.error = "Failed to get curl handle";
    return response;
  }

  struct curl_slist* headers = nullptr;
  headers = curl_slist_append(headers, "Content-Type: application/octet-stream");
  S3SetupAuth(curl, &headers, region, accessKeyId, secretAccessKey, sessionToken);

  S3UploadData uploadData;
  uploadData.data = data;
  uploadData.size = dataSize;
  uploadData.pos = 0;

  curl_easy_setopt(curl, CURLOPT_URL, url.c_str());
  curl_easy_setopt(curl, CURLOPT_UPLOAD, 1L);
  curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
  curl_easy_setopt(curl, CURLOPT_READFUNCTION, S3ReadCallback);
  curl_easy_setopt(curl, CURLOPT_READDATA, &uploadData);
  curl_easy_setopt(curl, CURLOPT_INFILESIZE_LARGE, (curl_off_t)dataSize);
  curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, S3WriteCallback);
  curl_easy_setopt(curl, CURLOPT_WRITEDATA, &response.body);
  curl_easy_setopt(curl, CURLOPT_TIMEOUT, 300L);
  curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L);
  curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);

  CURLcode res = curl_easy_perform(curl);
  if (res != CURLE_OK) {
    response.error = curl_easy_strerror(res);
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3HttpPut curl error: %s (url: %s)", response.error.c_str(), url.c_str())
  } else {
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &response.status_code);
    if (response.status_code < 200 || response.status_code >= 300) {
      LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3HttpPut HTTP %ld (url: %s, body: %s)", response.status_code, url.c_str(), response.body.c_str())
    }
  }

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3HttpPut: status=%ld, error=%s", response.status_code, response.error.c_str())
  curl_slist_free_all(headers);

  return response;
}

// HTTP DELETE request with SigV4 auth
static CurlResponse S3HttpDelete(const std::string& url,
                                 const std::string& region,
                                 const std::string& accessKeyId,
                                 const std::string& secretAccessKey,
                                 const std::string& sessionToken) {
  struct Longtail_LogContextFmt_Private* ctx = 0;
  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3HttpDelete: url=%s", url.c_str())
  CurlResponse response;
  response.status_code = 0;

  CURL* curl = GetCurlHandle();
  if (!curl) {
    response.error = "Failed to get curl handle";
    return response;
  }

  struct curl_slist* headers = nullptr;
  S3SetupAuth(curl, &headers, region, accessKeyId, secretAccessKey, sessionToken);

  curl_easy_setopt(curl, CURLOPT_URL, url.c_str());
  curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, "DELETE");
  curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
  curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, S3WriteCallback);
  curl_easy_setopt(curl, CURLOPT_WRITEDATA, &response.body);
  curl_easy_setopt(curl, CURLOPT_TIMEOUT, 30L);
  curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L);
  curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);

  CURLcode res = curl_easy_perform(curl);
  if (res != CURLE_OK) {
    response.error = curl_easy_strerror(res);
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3HttpDelete curl error: %s (url: %s)", response.error.c_str(), url.c_str())
  } else {
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &response.status_code);
    if (response.status_code < 200 || response.status_code >= 300) {
      LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3HttpDelete HTTP %ld (url: %s, body: %s)", response.status_code, url.c_str(), response.body.c_str())
    }
  }

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3HttpDelete: status=%ld, error=%s", response.status_code, response.error.c_str())
  curl_slist_free_all(headers);

  return response;
}

// HTTP server-side COPY (S3 CopyObject) with SigV4 auth.
// Uses PUT with x-amz-copy-source header: no data transfer to/from client.
static CurlResponse S3HttpCopy(const std::string& targetUrl,
                                const std::string& bucket,
                                const std::string& sourceKey,
                                const std::string& region,
                                const std::string& accessKeyId,
                                const std::string& secretAccessKey,
                                const std::string& sessionToken) {
  struct Longtail_LogContextFmt_Private* ctx = 0;
  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3HttpCopy: target=%s, source=/%s/%s", targetUrl.c_str(), bucket.c_str(), sourceKey.c_str())
  CurlResponse response;
  response.status_code = 0;

  CURL* curl = GetCurlHandle();
  if (!curl) {
    response.error = "Failed to get curl handle";
    return response;
  }

  struct curl_slist* headers = nullptr;

  // Strip leading slash from source key
  std::string cleanKey = sourceKey;
  while (!cleanKey.empty() && cleanKey[0] == '/') {
    cleanKey.erase(0, 1);
  }
  std::string copySource = "/" + bucket + "/" + cleanKey;
  std::string copyHeader = "x-amz-copy-source: " + copySource;
  headers = curl_slist_append(headers, copyHeader.c_str());

  S3SetupAuth(curl, &headers, region, accessKeyId, secretAccessKey, sessionToken);

  curl_easy_setopt(curl, CURLOPT_URL, targetUrl.c_str());
  curl_easy_setopt(curl, CURLOPT_UPLOAD, 1L);
  curl_easy_setopt(curl, CURLOPT_INFILESIZE_LARGE, (curl_off_t)0);
  curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
  curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, S3WriteCallback);
  curl_easy_setopt(curl, CURLOPT_WRITEDATA, &response.body);
  curl_easy_setopt(curl, CURLOPT_TIMEOUT, 60L);
  curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L);
  curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);

  CURLcode res = curl_easy_perform(curl);
  if (res != CURLE_OK) {
    response.error = curl_easy_strerror(res);
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3HttpCopy curl error: %s (target: %s)", response.error.c_str(), targetUrl.c_str())
  } else {
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &response.status_code);
    if (response.status_code < 200 || response.status_code >= 300) {
      LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3HttpCopy HTTP %ld (target: %s, body: %s)", response.status_code, targetUrl.c_str(), response.body.c_str())
    }
  }

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3HttpCopy: status=%ld, error=%s", response.status_code, response.error.c_str())
  curl_slist_free_all(headers);

  return response;
}

// ============================================================================
// S3 Storage API Implementation (Longtail_StorageAPI interface)
// ============================================================================

static void S3StorageAPI_Dispose(struct Longtail_API* storage_api) {
  MAKE_LOG_CONTEXT_FIELDS(ctx)
  LONGTAIL_LOGFIELD(storage_api, "%p")
  MAKE_LOG_CONTEXT_WITH_FIELDS(ctx, 0, LONGTAIL_LOG_LEVEL_DEBUG)

  LONGTAIL_FATAL_ASSERT(ctx, storage_api != 0, return);

  struct S3StorageAPI* s3_api = (struct S3StorageAPI*)storage_api;
  free(s3_api->m_Endpoint);
  free(s3_api->m_Region);
  free(s3_api->m_BucketName);
  free(s3_api->m_AccessKeyId);
  free(s3_api->m_SecretAccessKey);
  free(s3_api->m_SessionToken);
  delete s3_api->m_UploadFailures;

  Longtail_Free(storage_api);
}

struct UploadFailures* S3StorageAPI_GetUploadFailures(struct Longtail_StorageAPI* storage_api) {
  return ((struct S3StorageAPI*)storage_api)->m_UploadFailures;
}

void S3StorageAPI_SetUploadQueue(struct Longtail_StorageAPI* storage_api, UploadQueue* queue) {
  ((struct S3StorageAPI*)storage_api)->m_UploadQueue = queue;
}

static int S3StorageAPI_OpenReadFile(
    struct Longtail_StorageAPI* storage_api,
    const char* path,
    Longtail_StorageAPI_HOpenFile* out_open_file) {
  struct Longtail_LogContextFmt_Private* ctx = 0;

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, path != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, out_open_file != 0, return EINVAL);

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_OpenReadFile: path=%s", path)

  S3StorageAPI_OpenFile* open_file = (struct S3StorageAPI_OpenFile*)Longtail_Alloc(
      "S3StorageAPI_OpenFile",
      sizeof(struct S3StorageAPI_OpenFile));

  if (!open_file) {
    return ENOMEM;
  }

  new (open_file) S3StorageAPI_OpenFile();
  open_file->m_Path = Longtail_Strdup(path);
  open_file->m_IsWriteMode = 0;
  *out_open_file = (Longtail_StorageAPI_HOpenFile)open_file;

  return 0;
}

static int S3StorageAPI_GetSize(
    struct Longtail_StorageAPI* storage_api,
    Longtail_StorageAPI_HOpenFile f,
    uint64_t* out_size) {
  struct Longtail_LogContextFmt_Private* ctx = 0;

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, f != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, out_size != 0, return EINVAL);

  struct S3StorageAPI* s3_api = (struct S3StorageAPI*)storage_api;
  { int err = S3_RefreshCredentialsIfNeeded(s3_api); if (err) return err; }
  S3StorageAPI_OpenFile* open_file = (struct S3StorageAPI_OpenFile*)f;

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_GetSize: path=%s", open_file->m_Path)

  std::string url = S3BuildUrl(s3_api->m_Endpoint, s3_api->m_BucketName, open_file->m_Path);
  CurlResponse r = S3HttpHead(url, s3_api->m_Region, s3_api->m_AccessKeyId, s3_api->m_SecretAccessKey, s3_api->m_SessionToken);

  if (r.status_code >= 200 && r.status_code < 300) {
    auto it = r.headers.find("content-length");
    if (it != r.headers.end()) {
      *out_size = std::stoull(it->second);
      LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_GetSize: path=%s, size=%" PRIu64, open_file->m_Path, *out_size)
      return 0;
    }
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_GetSize: path=%s, no content-length header", open_file->m_Path)
    return ENOENT;
  }

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_GetSize: path=%s, status=%ld", open_file->m_Path, r.status_code)
  if (r.status_code == 404) return ENOENT;
  return r.status_code > 0 ? EIO : EIO;
}

static int S3StorageAPI_Read(
    struct Longtail_StorageAPI* storage_api,
    Longtail_StorageAPI_HOpenFile f,
    uint64_t offset,
    uint64_t length,
    void* output) {
  struct Longtail_LogContextFmt_Private* ctx = 0;

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, f != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, output != 0, return EINVAL);

  struct S3StorageAPI* s3_api = (struct S3StorageAPI*)storage_api;
  { int err = S3_RefreshCredentialsIfNeeded(s3_api); if (err) return err; }
  S3StorageAPI_OpenFile* open_file = (struct S3StorageAPI_OpenFile*)f;

  std::string url = S3BuildUrl(s3_api->m_Endpoint, s3_api->m_BucketName, open_file->m_Path);
  CurlResponse r = S3HttpGet(url, s3_api->m_Region, s3_api->m_AccessKeyId, s3_api->m_SecretAccessKey, s3_api->m_SessionToken);

  if (r.status_code >= 200 && r.status_code < 300) {
    if (offset > r.body.length()) {
      LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_Read: path=%s, offset %" PRIu64 " > body size %zu", open_file->m_Path, offset, r.body.length())
      return EIO;
    }

    uint64_t adjustedLength = r.body.length() - offset;
    if (length < adjustedLength) {
      adjustedLength = length;
    }

    memcpy(output, r.body.c_str() + offset, adjustedLength);
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_Read: path=%s, read %" PRIu64 " bytes", open_file->m_Path, adjustedLength)
    return 0;
  }

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_Read: path=%s, failed status=%ld", open_file->m_Path, r.status_code)
  if (r.status_code == 404) return ENOENT;
  return EIO;
}

static int S3StorageAPI_OpenWriteFile(
    struct Longtail_StorageAPI* storage_api,
    const char* path,
    uint64_t initial_size,
    Longtail_StorageAPI_HOpenFile* out_open_file) {
  struct Longtail_LogContextFmt_Private* ctx = 0;

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, path != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, out_open_file != 0, return EINVAL);

  struct S3StorageAPI* s3_api = (struct S3StorageAPI*)storage_api;

  S3StorageAPI_OpenFile* open_file = (struct S3StorageAPI_OpenFile*)Longtail_Alloc(
      "S3StorageAPI_OpenFile",
      sizeof(struct S3StorageAPI_OpenFile));

  if (!open_file) {
    return ENOMEM;
  }

  new (open_file) S3StorageAPI_OpenFile();
  open_file->m_Path = Longtail_Strdup(path);
  open_file->m_IsWriteMode = 1;
  *out_open_file = (Longtail_StorageAPI_HOpenFile)open_file;

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_OpenWriteFile: path=%s, initial_size=%" PRIu64, path, initial_size)

  s3_api->m_NumAddedBlocks++;

  return 0;
}

static int S3StorageAPI_Write(
    struct Longtail_StorageAPI* storage_api,
    Longtail_StorageAPI_HOpenFile f,
    uint64_t offset,
    uint64_t length,
    const void* input) {
  struct Longtail_LogContextFmt_Private* ctx = 0;

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, f != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, input != 0, return EINVAL);

  S3StorageAPI_OpenFile* open_file = (struct S3StorageAPI_OpenFile*)f;

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_Write: path=%s, offset=%" PRIu64 ", length=%" PRIu64 ", buffer_size=%zu",
               open_file->m_Path, offset, length, open_file->m_WriteBuffer.size())

  // Buffer only; the actual PUT happens in CloseFile.
  // Longtail_WriteStoredBlock calls Write twice (block index metadata, then
  // block content). Buffering avoids a redundant intermediate PUT of the
  // incomplete data. Combined with LONGTAIL_STORAGE_FLAG_OBJECT_STORAGE
  // (which skips the temp-file + rename in FSBlockStore), this gives us
  // 1 HEAD + 1 PUT = 2 HTTP requests per block.
  size_t required = (size_t)offset + (size_t)length;
  if (required > open_file->m_WriteBuffer.size()) {
    open_file->m_WriteBuffer.resize(required, '\0');
  }
  memcpy(&open_file->m_WriteBuffer[(size_t)offset], input, (size_t)length);

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_Write: buffered, path=%s, total_size=%zu", open_file->m_Path, open_file->m_WriteBuffer.size())
  return 0;
}

static int S3StorageAPI_SetSize(
    struct Longtail_StorageAPI* storage_api,
    Longtail_StorageAPI_HOpenFile f,
    uint64_t length) {
  // No-op for object storage
  return 0;
}

static int S3StorageAPI_SetPermissions(
    struct Longtail_StorageAPI* storage_api,
    const char* path,
    uint16_t permissions) {
  // No-op for object storage
  return 0;
}

static int S3StorageAPI_GetPermissions(
    struct Longtail_StorageAPI* storage_api,
    const char* path,
    uint16_t* out_permissions) {
  struct Longtail_LogContextFmt_Private* ctx = 0;

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, path != 0, return EINVAL);

  *out_permissions = 0644;
  return 0;
}

// Sends one buffered object as a PUT, with retries. This cannot return an
// error (CloseFile cannot), so a PUT that fails for good is recorded on the
// adapter for the caller to check. See upload-status.h.
static void S3UploadBuffer(struct S3StorageAPI* s3_api, const char* path, const std::string& buffer) {
  struct Longtail_LogContextFmt_Private* ctx = 0;
  if (s3_api->m_Handle && s3_api->m_Handle->canceled) {
    // Queued behind a cancel: sending it would only delay the cancel.
    s3_api->m_UploadFailures->Record(path, "canceled");
    return;
  }
  std::string url = S3BuildUrl(s3_api->m_Endpoint, s3_api->m_BucketName, path);

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_CloseFile: uploading %zu bytes to %s", buffer.size(), path)

  int refresh_err = 0;
  CurlResponse r = UploadWithRetry(s3_api->m_Handle, [&]() {
    // Inside the retry so an attempt that outlives the credentials gets new
    // ones.
    refresh_err = S3_RefreshCredentialsIfNeeded(s3_api);
    if (refresh_err) {
      CurlResponse failed;
      failed.status_code = 401;  // not retryable
      failed.error = "credential refresh failed";
      return failed;
    }
    return S3HttpPut(url, s3_api->m_Region, s3_api->m_AccessKeyId, s3_api->m_SecretAccessKey, s3_api->m_SessionToken,
                     buffer.data(), buffer.size());
  });
  if (!refresh_err && IsAlreadyStoredUnderLock(r.status_code, r.body)) {
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_CloseFile: %s is already stored under a bucket lock", path)
    return;
  }
  if (r.status_code < 200 || r.status_code >= 300) {
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3StorageAPI_CloseFile: PUT failed HTTP %ld, curl_error: %s, path: %s",
                 r.status_code, r.error.c_str(), path)
    s3_api->m_UploadFailures->Record(
        path,
        refresh_err ? std::string("credential refresh failed") : DescribeUploadResult(r.status_code, r.error));
  }
}

static void S3StorageAPI_CloseFile(struct Longtail_StorageAPI* storage_api, Longtail_StorageAPI_HOpenFile f) {
  struct Longtail_LogContextFmt_Private* ctx = 0;

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return);
  LONGTAIL_VALIDATE_INPUT(ctx, f != 0, return);

  S3StorageAPI_OpenFile* open_file = (struct S3StorageAPI_OpenFile*)f;

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_CloseFile: path=%s, is_write=%d, buffer_size=%zu",
               open_file->m_Path, open_file->m_IsWriteMode, open_file->m_WriteBuffer.size())

  // Flush the write buffer to the store as a single PUT.
  // Write() only buffers; the upload happens here so that multiple Write()
  // calls (e.g., block index + block data) are coalesced into one request.
  if (open_file->m_IsWriteMode && !open_file->m_WriteBuffer.empty()) {
    struct S3StorageAPI* s3_api = (struct S3StorageAPI*)storage_api;
    if (s3_api->m_UploadQueue) {
      // The queue's threads send it; this worker goes back to building blocks.
      // The upload owns its own copy of the path and the buffer, since the
      // open file is freed below.
      const uint64_t bytes = open_file->m_WriteBuffer.size();
      std::string path(open_file->m_Path);
      std::string buffer = std::move(open_file->m_WriteBuffer);
      s3_api->m_UploadQueue->Enqueue(bytes, [s3_api, path = std::move(path), buffer = std::move(buffer)]() {
        try {
          S3UploadBuffer(s3_api, path.c_str(), buffer);
        } catch (...) {
          s3_api->m_UploadFailures->Record(path.c_str(), "upload threw an exception");
        }
      });
    } else {
      S3UploadBuffer(s3_api, open_file->m_Path, open_file->m_WriteBuffer);
    }
  }

  Longtail_Free(open_file->m_Path);
  open_file->~S3StorageAPI_OpenFile();
  Longtail_Free(open_file);
}

static int S3StorageAPI_CreateDir(struct Longtail_StorageAPI* storage_api, const char* path) {
  // Object storage has no real directories
  return 0;
}

static int S3StorageAPI_RenameFile(struct Longtail_StorageAPI* storage_api, const char* source_path, const char* target_path) {
  struct Longtail_LogContextFmt_Private* ctx = 0;

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, source_path != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, target_path != 0, return EINVAL);

  struct S3StorageAPI* s3_api = (struct S3StorageAPI*)storage_api;
  { int err = S3_RefreshCredentialsIfNeeded(s3_api); if (err) return err; }

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_RenameFile: source=%s, target=%s", source_path, target_path)

  // Use S3 CopyObject (server-side copy, no data transfer) instead of
  // the old GET+PUT+DELETE which downloaded the entire object back.
  // Note: With LONGTAIL_STORAGE_FLAG_OBJECT_STORAGE, FSBlockStore writes
  // directly to the final path and never calls RenameFile for blocks.
  // This codepath is only hit for non-block files (e.g., store index).
  std::string sourceUrl = S3BuildUrl(s3_api->m_Endpoint, s3_api->m_BucketName, source_path);
  std::string targetUrl = S3BuildUrl(s3_api->m_Endpoint, s3_api->m_BucketName, target_path);

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_RenameFile: CopyObject %s -> %s", source_path, target_path)

  CurlResponse copyResp = S3HttpCopy(targetUrl, s3_api->m_BucketName, source_path,
                                     s3_api->m_Region, s3_api->m_AccessKeyId, s3_api->m_SecretAccessKey, s3_api->m_SessionToken);
  if (copyResp.status_code < 200 || copyResp.status_code >= 300) {
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3StorageAPI_RenameFile: CopyObject failed HTTP %ld", copyResp.status_code)
    return (copyResp.status_code == 404) ? ENOENT : EIO;
  }

  // Delete source after successful copy
  CurlResponse delResp = S3HttpDelete(sourceUrl, s3_api->m_Region, s3_api->m_AccessKeyId, s3_api->m_SecretAccessKey, s3_api->m_SessionToken);
  if (delResp.status_code != 404 && (delResp.status_code < 200 || delResp.status_code >= 300)) {
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_WARNING, "S3StorageAPI_RenameFile: DELETE source failed HTTP %ld (non-fatal)", delResp.status_code)
  }

  return 0;
}

static char* S3StorageAPI_ConcatPath(struct Longtail_StorageAPI* storage_api, const char* root_path, const char* sub_path) {
  struct Longtail_LogContextFmt_Private* ctx = 0;

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return 0);
  LONGTAIL_VALIDATE_INPUT(ctx, root_path != 0, return 0);
  LONGTAIL_VALIDATE_INPUT(ctx, sub_path != 0, return 0);

  std::string result = std::string(root_path) + "/" + std::string(sub_path);
  char* path = (char*)Longtail_Alloc("ConcatPath", result.length() + 1);
  if (!path) {
    return 0;
  }
  strcpy(path, result.c_str());
  return path;
}

static int S3StorageAPI_IsDir(struct Longtail_StorageAPI* storage_api, const char* path) {
  // Object storage has no directories
  return 0;
}

static int S3StorageAPI_IsFile(struct Longtail_StorageAPI* storage_api, const char* path) {
  struct Longtail_LogContextFmt_Private* ctx = 0;

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, path != 0, return EINVAL);

  struct S3StorageAPI* s3_api = (struct S3StorageAPI*)storage_api;

  std::string url = S3BuildUrl(s3_api->m_Endpoint, s3_api->m_BucketName, path);
  CurlResponse r = S3HttpHead(url, s3_api->m_Region, s3_api->m_AccessKeyId, s3_api->m_SecretAccessKey, s3_api->m_SessionToken);

  int result = (r.status_code >= 200 && r.status_code < 300) ? 1 : 0;
  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_IsFile: path=%s, result=%d, status=%ld", path, result, r.status_code)
  return result;
}

static int S3StorageAPI_RemoveDir(struct Longtail_StorageAPI* storage_api, const char* path) {
  // Object storage has no directories: no-op
  return 0;
}

static int S3StorageAPI_RemoveFile(struct Longtail_StorageAPI* storage_api, const char* path) {
  struct Longtail_LogContextFmt_Private* ctx = 0;

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return EINVAL);
  LONGTAIL_VALIDATE_INPUT(ctx, path != 0, return EINVAL);

  struct S3StorageAPI* s3_api = (struct S3StorageAPI*)storage_api;

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_RemoveFile: path=%s", path)

  std::string url = S3BuildUrl(s3_api->m_Endpoint, s3_api->m_BucketName, path);
  CurlResponse r = S3HttpDelete(url, s3_api->m_Region, s3_api->m_AccessKeyId, s3_api->m_SecretAccessKey, s3_api->m_SessionToken);

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_RemoveFile: path=%s, status=%ld", path, r.status_code)
  if (r.status_code >= 200 && r.status_code < 300) return 0;
  if (r.status_code == 404) return 0;  // Already deleted
  return EIO;
}

// Directory iteration: not implemented (same as SeaweedFS)
static int S3StorageAPI_StartFind(struct Longtail_StorageAPI* storage_api, const char* path, Longtail_StorageAPI_HIterator* out_iterator) {
  return ENOENT;
}

static int S3StorageAPI_FindNext(struct Longtail_StorageAPI* storage_api, Longtail_StorageAPI_HIterator iterator) {
  return ENOENT;
}

static void S3StorageAPI_CloseFind(struct Longtail_StorageAPI* storage_api, Longtail_StorageAPI_HIterator iterator) {
}

static int S3StorageAPI_GetEntryProperties(
    struct Longtail_StorageAPI* storage_api,
    Longtail_StorageAPI_HIterator iterator,
    struct Longtail_StorageAPI_EntryProperties* out_properties) {
  return ENOENT;
}

static int S3StorageAPI_LockFile(struct Longtail_StorageAPI* storage_api, const char* path, Longtail_StorageAPI_HLockFile* out_lock_file) {
  MAKE_LOG_CONTEXT_FIELDS(ctx)
  LONGTAIL_LOGFIELD(storage_api, "%p"),
      LONGTAIL_LOGFIELD(path, "%s"),
      LONGTAIL_LOGFIELD(out_lock_file, "%p")
          MAKE_LOG_CONTEXT_WITH_FIELDS(ctx, 0, LONGTAIL_LOG_LEVEL_DEBUG);

  LONGTAIL_FATAL_ASSERT(ctx, storage_api != 0, return EINVAL);
  LONGTAIL_FATAL_ASSERT(ctx, path != 0, return EINVAL);
  LONGTAIL_FATAL_ASSERT(ctx, out_lock_file != 0, return EINVAL);

  struct S3StorageAPI* s3_api = (struct S3StorageAPI*)storage_api;

  char* lock_path = (char*)Longtail_Alloc("S3StorageAPI_LockFile", strlen(path) + 5 + 1);
  if (!lock_path) {
    return ENOMEM;
  }

  strcpy(lock_path, path);
  strcat(lock_path, ".lock");

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_LockFile: %s", lock_path);

  // Wait for lock file to not exist
  while (S3StorageAPI_IsFile(storage_api, lock_path)) {
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
  }

  S3StorageAPI_OpenFile* open_file = (struct S3StorageAPI_OpenFile*)Longtail_Alloc(
      "S3StorageAPI_LockFile",
      sizeof(struct S3StorageAPI_OpenFile));

  if (!open_file) {
    Longtail_Free(lock_path);
    return ENOMEM;
  }

  // Create lock file by PUTting an empty object
  std::string url = S3BuildUrl(s3_api->m_Endpoint, s3_api->m_BucketName, lock_path);
  const char lockData[] = "lock";
  CurlResponse r = S3HttpPut(url, s3_api->m_Region, s3_api->m_AccessKeyId, s3_api->m_SecretAccessKey, s3_api->m_SessionToken,
                             lockData, 4);

  if (r.status_code >= 200 && r.status_code < 300) {
    memset(open_file, 0, sizeof(struct S3StorageAPI_OpenFile));
    open_file->m_Path = lock_path;
    *out_lock_file = (Longtail_StorageAPI_HLockFile)open_file;
    return 0;
  } else {
    Longtail_Free(lock_path);
    Longtail_Free(open_file);
    return EIO;
  }
}

static int S3StorageAPI_UnlockFile(struct Longtail_StorageAPI* storage_api, Longtail_StorageAPI_HLockFile lock_file) {
  MAKE_LOG_CONTEXT_FIELDS(ctx)
  LONGTAIL_LOGFIELD(storage_api, "%p"),
      LONGTAIL_LOGFIELD(lock_file, "%p")
          MAKE_LOG_CONTEXT_WITH_FIELDS(ctx, 0, LONGTAIL_LOG_LEVEL_DEBUG);

  LONGTAIL_FATAL_ASSERT(ctx, storage_api != 0, return EINVAL);
  LONGTAIL_FATAL_ASSERT(ctx, lock_file != 0, return EINVAL);

  struct S3StorageAPI* s3_api = (struct S3StorageAPI*)storage_api;
  S3StorageAPI_OpenFile* open_file = (struct S3StorageAPI_OpenFile*)lock_file;

  std::string url = S3BuildUrl(s3_api->m_Endpoint, s3_api->m_BucketName, open_file->m_Path);

  LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_DEBUG, "S3StorageAPI_UnlockFile: %s", url.c_str());

  CurlResponse r = S3HttpDelete(url, s3_api->m_Region, s3_api->m_AccessKeyId, s3_api->m_SecretAccessKey, s3_api->m_SessionToken);

  Longtail_Free(open_file->m_Path);
  Longtail_Free(open_file);

  // 404 is OK: lock file might have been deleted already
  return (r.status_code == 404 || (r.status_code >= 200 && r.status_code < 300)) ? 0 : EIO;
}

static char* S3StorageAPI_GetParentPath(
    struct Longtail_StorageAPI* storage_api,
    const char* path) {
  MAKE_LOG_CONTEXT_FIELDS(ctx)
  LONGTAIL_LOGFIELD(storage_api, "%p"),
      LONGTAIL_LOGFIELD(path, "%s"),
      MAKE_LOG_CONTEXT_WITH_FIELDS(ctx, 0, LONGTAIL_LOG_LEVEL_OFF);

  LONGTAIL_VALIDATE_INPUT(ctx, storage_api != 0, return 0);
  LONGTAIL_VALIDATE_INPUT(ctx, path != 0, return 0);

  return Longtail_GetParentPath(path);
}

static int S3StorageAPI_MapFile(
    struct Longtail_StorageAPI* storage_api,
    Longtail_StorageAPI_HOpenFile f,
    uint64_t offset,
    uint64_t length,
    Longtail_StorageAPI_HFileMap* out_file_map,
    const void** out_data_ptr) {
  // Not supported for remote storage
  return ENOTSUP;
}

static void S3StorageAPI_UnmapFile(
    struct Longtail_StorageAPI* storage_api,
    Longtail_StorageAPI_HFileMap m) {
  // Not supported for remote storage
}

// ============================================================================
// S3 Storage API Init / Create
// ============================================================================

static int S3StorageAPI_Init(
    void* mem,
    struct Longtail_StorageAPI** out_storage_api) {
  MAKE_LOG_CONTEXT_FIELDS(ctx)
  LONGTAIL_LOGFIELD(mem, "%p"),
      LONGTAIL_LOGFIELD(out_storage_api, "%p")
          MAKE_LOG_CONTEXT_WITH_FIELDS(ctx, 0, LONGTAIL_LOG_LEVEL_DEBUG);

  LONGTAIL_VALIDATE_INPUT(ctx, mem != 0, return 0);
  struct Longtail_StorageAPI* api = Longtail_MakeStorageAPI(
      mem,
      S3StorageAPI_Dispose,
      S3StorageAPI_OpenReadFile,
      S3StorageAPI_GetSize,
      S3StorageAPI_Read,
      S3StorageAPI_OpenWriteFile,
      S3StorageAPI_Write,
      S3StorageAPI_SetSize,
      S3StorageAPI_SetPermissions,
      S3StorageAPI_GetPermissions,
      S3StorageAPI_CloseFile,
      S3StorageAPI_CreateDir,
      S3StorageAPI_RenameFile,
      S3StorageAPI_ConcatPath,
      S3StorageAPI_IsDir,
      S3StorageAPI_IsFile,
      S3StorageAPI_RemoveDir,
      S3StorageAPI_RemoveFile,
      S3StorageAPI_StartFind,
      S3StorageAPI_FindNext,
      S3StorageAPI_CloseFind,
      S3StorageAPI_GetEntryProperties,
      S3StorageAPI_LockFile,
      S3StorageAPI_UnlockFile,
      S3StorageAPI_GetParentPath,
      S3StorageAPI_MapFile,
      S3StorageAPI_UnmapFile);
  *out_storage_api = api;
  return 0;
}

struct Longtail_StorageAPI* CreateS3StorageAPI(
    const char* endpoint,
    const char* region,
    const char* bucketName,
    const char* accessKeyId,
    const char* secretAccessKey,
    const char* sessionToken,
    struct WrapperAsyncHandle* handle,
    uint64_t tokenExpirationMs) {
  MAKE_LOG_CONTEXT(ctx, 0, LONGTAIL_LOG_LEVEL_DEBUG)

  void* mem = Longtail_Alloc("S3StorageAPI", sizeof(struct S3StorageAPI));
  if (!mem) {
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "Longtail_Alloc() failed with %d", ENOMEM)
    return 0;
  }
  struct Longtail_StorageAPI* storage_api;
  int err = S3StorageAPI_Init(mem, &storage_api);
  if (err) {
    LONGTAIL_LOG(ctx, LONGTAIL_LOG_LEVEL_ERROR, "S3StorageAPI_Init() failed with %d", err)
    return 0;
  }

  struct S3StorageAPI* s3_api = (struct S3StorageAPI*)storage_api;
  s3_api->m_Endpoint = strdup(endpoint);
  s3_api->m_Region = strdup(region ? region : "auto");
  s3_api->m_BucketName = strdup(bucketName);
  s3_api->m_AccessKeyId = strdup(accessKeyId);
  s3_api->m_SecretAccessKey = strdup(secretAccessKey);
  s3_api->m_SessionToken = sessionToken ? strdup(sessionToken) : strdup("");
  s3_api->m_NumAddedBlocks = 0;
  s3_api->m_Handle = handle;
  s3_api->m_UploadFailures = new UploadFailures();
  s3_api->m_UploadQueue = nullptr;
  if (handle) {
    handle->tokenExpirationMs = tokenExpirationMs;
  }

  // Mark as object storage so FSBlockStore skips temp-file + rename pattern
  storage_api->m_StorageFlags = LONGTAIL_STORAGE_FLAG_OBJECT_STORAGE;

  return storage_api;
}
