#include "../util/cancel.h"
#include "../util/existing-content.h"
#include "../util/flush.h"
#include "../util/progress.h"
#include "../util/upload-queue.h"
#include "../util/upload-status.h"
#include "../util/version-index-io.h"
#include "main.h"
#include "../util/asset-path.h"

#include <iostream>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

// POST /existing-content (see the core server's routes/existing-content.ts):
// which of `chunks` the store already has, as a store index of the blocks to
// reuse. Asked in batches so a huge first submit does not send one enormous
// request; the answers are merged. On failure returns an errno and sets
// `out_status` to the HTTP status (0 if the request did not complete).
static int FetchExistingContent(
    const char* backendUrl,
    const char* jwt,
    uint32_t hashIdentifier,
    uint32_t minBlockUsagePercent,
    uint32_t chunkCount,
    const TLongtail_Hash* chunks,
    WrapperAsyncHandle* handle,
    struct Longtail_StoreIndex** out,
    long* out_status) {
  *out = 0;
  *out_status = 0;
  const uint32_t BATCH = 4 * 1024 * 1024;
  struct Longtail_StoreIndex* merged = 0;
  int err = Longtail_CreateStoreIndexFromBlocks(0, 0, &merged);
  if (err) return err;

  for (uint32_t start = 0; start < chunkCount || start == 0; start += BATCH) {
    const uint32_t n = chunkCount - start < BATCH ? chunkCount - start : BATCH;
    std::string body;
    body.reserve(20 + (size_t)n * 8);
    body.append("CPEC", 4);
    auto put32 = [&](uint32_t v) { body.append(reinterpret_cast<const char*>(&v), 4); };
    put32(1);
    put32(hashIdentifier);
    put32(minBlockUsagePercent);
    put32(n);
    if (n > 0) body.append(reinterpret_cast<const char*>(chunks + start), (size_t)n * 8);

    CURL* curl = curl_easy_init();
    if (!curl) {
      Longtail_Free(merged);
      return ENOMEM;
    }
    std::string response;
    auto write_callback = [](void* contents, size_t size, size_t nmemb, void* userp) -> size_t {
      static_cast<std::string*>(userp)->append(static_cast<char*>(contents), size * nmemb);
      return size * nmemb;
    };
    auto progress_callback = [](void* clientp, curl_off_t, curl_off_t, curl_off_t, curl_off_t) -> int {
      return static_cast<WrapperAsyncHandle*>(clientp)->canceled ? 1 : 0;
    };
    struct curl_slist* headers = nullptr;
    std::string auth = std::string("Authorization: Bearer ") + jwt;
    headers = curl_slist_append(headers, auth.c_str());
    headers = curl_slist_append(headers, "Content-Type: application/octet-stream");
    std::string url = std::string(backendUrl) + "/existing-content";
    curl_easy_setopt(curl, CURLOPT_URL, url.c_str());
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
    curl_easy_setopt(curl, CURLOPT_POSTFIELDS, body.data());
    curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)body.size());
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, +write_callback);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &response);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L);
    // A cold server may load the repo's index first; give it time.
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 180L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, +progress_callback);
    curl_easy_setopt(curl, CURLOPT_XFERINFODATA, handle);
    curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
    CURLcode res = curl_easy_perform(curl);
    long status = 0;
    if (res == CURLE_OK) curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
    curl_slist_free_all(headers);
    curl_easy_cleanup(curl);

    if (res != CURLE_OK || status != 200) {
      *out_status = status;
      Longtail_Free(merged);
      if (handle->canceled) return ECANCELED;
      std::cerr << "existing-content request failed (" << status << "): " << response << std::endl;
      return EIO;
    }

    struct Longtail_StoreIndex* answer = 0;
    err = Longtail_ReadStoreIndexFromBuffer(response.data(), response.size(), &answer);
    if (err) {
      Longtail_Free(merged);
      return err;
    }
    struct Longtail_StoreIndex* next = 0;
    err = Longtail_MergeStoreIndex(merged, answer, &next);
    Longtail_Free(answer);
    Longtail_Free(merged);
    if (err) return err;
    merged = next;
    if (chunkCount == 0) break;
  }
  *out = merged;
  return 0;
}

int32_t SubmitSync(
    const char* BranchName,
    const char* ShelfName,
    int32_t ArtifactForChangelistNum,
    const char* ArtifactType,
    bool ArtifactReplace,
    const char* Message,
    uint32_t TargetChunkSize,
    uint32_t TargetBlockSize,
    uint32_t MaxChunksPerBlock,
    uint32_t MinBlockUsagePercent,
    const char* HashingAlgo,
    const char* CompressionAlgo,
    bool EnableMmapIndexing,
    bool EnableMmapBlockStore,
    const char* LocalRootPath,
    const char* RemoteBasePath,
    const char* BackendUrl,
    const char* API_JWT,
    const char* StorageType,
    const char* GatewayUrl,
    const char* JWT,
    uint64_t JWTExpirationMs,
    const char* S3Endpoint,
    const char* S3Region,
    const char* S3Bucket,
    const char* S3AccessKeyId,
    const char* S3SecretAccessKey,
    const char* S3SessionToken,
    bool KeepCheckedOut,
    const char* WorkspaceId,
    uint32_t NumModifications,
    const Checkpoint::Modification* Modifications,
    WrapperAsyncHandle* handle) {
  // Never read (and upload) a file from outside the workspace or its
  // .checkpoint directory, whatever the caller asks for.
  for (uint32_t i = 0; i < NumModifications; ++i) {
    const char* checked[] = {Modifications[i].IsDelete ? nullptr : Modifications[i].Path,
                             Modifications[i].OldPath};
    for (const char* p : checked) {
      if (!p) continue;
      const std::string unsafe = Checkpoint::UnsafeAssetPathReason(p);
      if (!unsafe.empty()) {
        const std::string step = std::string("Refusing to submit ") + p + ": " + unsafe;
        SetHandleStep(handle, step.c_str());
        handle->error = EINVAL;
        handle->settled = 1;
        return EINVAL;
      }
    }
  }

  struct Longtail_HashRegistryAPI* hash_registry = Longtail_CreateFullHashRegistry();
  struct Longtail_JobAPI* job_api = Longtail_CreateBikeshedJobAPI(Longtail_GetCPUCount(), 0);
  struct Longtail_CompressionRegistryAPI* compression_registry = Longtail_CreateFullCompressionRegistry();

  struct Longtail_StorageAPI* file_storage_api = Longtail_CreateFSStorageAPI();
  struct Longtail_StorageAPI* remote_storage_api;
  if (StorageType && strcmp(StorageType, "gateway") == 0) {
    remote_storage_api = CreateGatewayStorageAPI(GatewayUrl, JWT, handle, JWTExpirationMs);
  } else {
    remote_storage_api = CreateS3StorageAPI(S3Endpoint, S3Region, S3Bucket, S3AccessKeyId, S3SecretAccessKey, S3SessionToken, handle, JWTExpirationMs);
  }

  struct Longtail_BlockStoreAPI* store_block_fsstore_api = Longtail_CreateFSBlockStoreAPI(
      job_api,
      remote_storage_api,
      RemoteBasePath,
      0,
      EnableMmapBlockStore);

  struct Longtail_BlockStoreAPI* store_block_store_api = Longtail_CreateCompressBlockStoreAPI(
      store_block_fsstore_api,
      compression_registry);

  CheckpointCancelAPI cancel_api(handle);
  Longtail_CancelAPI_HCancelToken cancel_token = Longtail_CancelAPI_HCancelToken();

  struct Longtail_VersionIndex* source_version_index = 0;

  struct Longtail_HashAPI* hash_api;
  int HashingType = ParseHashingType(HashingAlgo);
  int err = hash_registry->GetHashAPI(hash_registry, HashingType, &hash_api);

  if (err) {
    SetHandleStep(handle, "Failed to get hash API");
    handle->error = err;
    handle->settled = 1;
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    SAFE_DISPOSE_API(hash_registry);
    return err;
  }

  struct Longtail_ChunkerAPI* chunker_api = Longtail_CreateHPCDCChunkerAPI();
  if (!chunker_api) {
    SetHandleStep(handle, "Failed to allocate memory for chunker API");
    handle->error = ENOMEM;
    handle->settled = 1;
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return ENOMEM;
  }

  uint32_t path_data_size = 0;
  for (uint32_t i = 0; i < NumModifications; ++i) {
    path_data_size += (uint32_t)strlen(Modifications[i].Path) + 1;
  }

  size_t file_infos_size = sizeof(struct Longtail_FileInfos) +
                           sizeof(uint32_t) * NumModifications +  // m_Permissions[path_count]
                           sizeof(uint32_t) * NumModifications +  // m_Offsets[path_count]
                           sizeof(uint64_t) * NumModifications +  // m_Sizes[path_count]
                           path_data_size +
                           33 * NumModifications;  // 33 is the maximum length of a SeaweedFS FileID

  struct Longtail_FileInfos* file_infos = (struct Longtail_FileInfos*)Longtail_Alloc("ModificationsFileInfos", file_infos_size);
  if (!file_infos) {
    SetHandleStep(handle, "Failed to allocate memory for file infos");
    handle->error = ENOMEM;
    handle->settled = 1;
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return ENOMEM;
  }

  char* p = (char*)&file_infos[1];
  file_infos->m_Count = 0;
  file_infos->m_PathDataSize = 0;
  file_infos->m_Sizes = (uint64_t*)p;
  p += sizeof(uint64_t) * NumModifications;
  file_infos->m_PathStartOffsets = (uint32_t*)p;
  p += sizeof(uint32_t) * NumModifications;
  file_infos->m_Permissions = (uint16_t*)p;
  p += sizeof(uint16_t) * NumModifications;
  file_infos->m_PathData = p;

  // Collect file sizes via directory enumeration instead of per-file
  // OpenReadFile. On Windows, FindFirstFile/FindNextFile returns sizes
  // from cached WIN32_FIND_DATAW: zero extra syscalls and no CreateFileW
  // retry loops (Sleep(1)×10) that made the old approach extremely slow.

  // Group non-delete modifications by parent directory
  struct ModEntry {
    uint32_t mod_index;
    std::string filename;
    uint64_t size;
    bool found;
    /** The file's permissions as read from disk, or 0 if not read. */
    uint16_t permissions = 0;
  };
  std::unordered_map<std::string, std::vector<ModEntry>> dir_to_files;

  for (uint32_t i = 0; i < NumModifications; ++i) {
    if (Modifications[i].IsDelete) {
      continue;
    }
    std::string path(Modifications[i].Path);
    size_t last_sep = path.find_last_of('/');
    std::string dir = (last_sep != std::string::npos) ? path.substr(0, last_sep) : "";
    std::string file = (last_sep != std::string::npos) ? path.substr(last_sep + 1) : path;
    dir_to_files[dir].push_back({i, std::move(file), 0, false});
  }

  // For each unique parent directory, enumerate to get file sizes
  for (auto& [dir, entries] : dir_to_files) {
    if (IsHandleCanceled(handle)) {
      Longtail_Free(file_infos);
      Longtail_Free(source_version_index);
      SAFE_DISPOSE_API(chunker_api);
      SAFE_DISPOSE_API(store_block_store_api);
      SAFE_DISPOSE_API(store_block_fsstore_api);
      SAFE_DISPOSE_API(file_storage_api);
      SAFE_DISPOSE_API(remote_storage_api);
      SAFE_DISPOSE_API(compression_registry);
      SAFE_DISPOSE_API(hash_registry);
      SAFE_DISPOSE_API(job_api);
      return ECANCELED;
    }

    // Build lookup: filename -> indices into entries vector. A path can appear
    // more than once in a single submit, so every entry sharing a name has to
    // be filled in; mapping a name to a single index would leave the others at
    // size 0, which silently commits them as empty files.
    std::unordered_map<std::string, std::vector<size_t>> name_lookup;
    for (size_t j = 0; j < entries.size(); ++j) {
      name_lookup[entries[j].filename].push_back(j);
    }

    char* search_path;
    if (dir.empty()) {
      search_path = Longtail_Strdup(LocalRootPath);
    } else {
      search_path = file_storage_api->ConcatPath(file_storage_api, LocalRootPath, dir.c_str());
    }

    uint32_t remaining = (uint32_t)entries.size();
    Longtail_StorageAPI_HIterator iterator = 0;
    int find_err = file_storage_api->StartFind(file_storage_api, search_path, &iterator);
    if (find_err == 0) {
      while (find_err == 0 && remaining > 0) {
        struct Longtail_StorageAPI_EntryProperties props;
        find_err = file_storage_api->GetEntryProperties(file_storage_api, iterator, &props);
        if (find_err != 0) {
          break;
        }
        // m_IsDir comes from stat(), but m_Name comes from d_type:
        // Longtail_GetFileName returns NULL unless d_type == DT_REG, and
        // d_type is DT_UNKNOWN on filesystems that do not carry it. So a
        // regular file can arrive here with m_IsDir == 0 and m_Name == NULL,
        // and handing NULL to std::string is undefined behaviour. Skipping the
        // match is safe: the entry stays unfound and gets sized directly below.
        if (!props.m_IsDir && props.m_Name != nullptr) {
          auto it = name_lookup.find(props.m_Name);
          if (it != name_lookup.end()) {
            for (size_t entry_index : it->second) {
              if (!entries[entry_index].found) {
                entries[entry_index].size = props.m_Size;
                entries[entry_index].permissions = props.m_Permissions;
                entries[entry_index].found = true;
                --remaining;
              }
            }
          }
        }
        find_err = file_storage_api->FindNext(file_storage_api, iterator);
        if (find_err == ENOENT) {
          find_err = 0;
          break;
        }
      }
      file_storage_api->CloseFind(file_storage_api, iterator);
    }
    Longtail_Free(search_path);
  }

  // Establish a trustworthy size for every entry the scan left uncertain, by
  // reading it through OpenReadFile/GetSize: the per-file path the batched
  // directory scan replaced in 5f3d675, and the one this code trusts most.
  //
  // Two kinds of entry land here.
  //
  //   1. The scan never saw the name (found == false). Leaving the entry at its
  //      initial 0 would hand Longtail a zero byte asset and commit an empty
  //      file over real content, so a file that cannot be sized at all fails
  //      the submit rather than committing a lie.
  //
  //   2. The scan reported 0 (found == true, size == 0). A zero is only
  //      legitimate if the file really is empty, so every zero the scan
  //      produces is re-read here and the direct answer wins, because
  //      committing an empty file over real content is the worst thing this
  //      codebase can do and one extra open per genuinely empty file costs
  //      nothing. A disagreement is reported on stderr rather than failing the
  //      submit: the direct read is authoritative, so the data is already
  //      correct, and a hard failure would turn a transient into a broken
  //      submit.
  //
  //      This was added when CI read a 276 byte file back as 0 bytes and the
  //      scan was the suspect. The scan has never been caught disagreeing: that
  //      failure, and a later one like it, came from the READ side reporting a
  //      finished read before its data was attached (see the completion
  //      ordering in ReadFileFromVersionAsync). The check stays as defence in
  //      depth, not because the scan is known to be wrong.
  for (auto& [dir, entries] : dir_to_files) {
    for (auto& entry : entries) {
      const bool verify_zero = entry.found && entry.size == 0;
      if (entry.found && !verify_zero) {
        continue;
      }

      const char* mod_path = Modifications[entry.mod_index].Path;
      char* full_path = file_storage_api->ConcatPath(file_storage_api, LocalRootPath, mod_path);

      int size_err = 0;
      std::string message;

      // A directory must never reach the sizing calls below. The scan above
      // skips m_IsDir entries, so a directory handed to us as a modification
      // always lands here, and on POSIX it would sail straight through:
      // fopen() on a directory SUCCEEDS, and fseek/ftell then reports the
      // inode size (4096 on ext4), so the entry looks like a perfectly good
      // asset. Longtail later pread()s it, gets EISDIR, and the read path
      // crashes the process with SIGSEGV rather than returning the error.
      //
      // Windows hides this: CreateFileW without FILE_FLAG_BACKUP_SEMANTICS
      // fails on a directory, so OpenReadFile errors out and the submit fails
      // cleanly. The bug is POSIX-only, which is why it took a Linux CI run to
      // surface it.
      //
      // Callers are expected to have expanded directories into their files
      // already (DaemonManager.expandDirectoriesForSubmit does this, and every
      // in-tree caller goes through it). This is the guard for one that does
      // not: an error naming the path beats both a crash and a corrupt asset.
      if (file_storage_api->IsDir(file_storage_api, full_path)) {
        size_err = EISDIR;
        message = std::string("Refusing to submit a directory as a file: ") + mod_path;
      } else {
        uint64_t direct_size = 0;
        Longtail_StorageAPI_HOpenFile open_file = 0;
        size_err = file_storage_api->OpenReadFile(file_storage_api, full_path, &open_file);
        if (size_err == 0) {
          size_err = file_storage_api->GetSize(file_storage_api, open_file, &direct_size);
          file_storage_api->CloseFile(file_storage_api, open_file);
        }
        if (size_err != 0) {
          message = std::string("Failed to read the size of ") + mod_path;
        } else {
          if (verify_zero && direct_size != 0) {
            // The scan and a direct read disagree, and the direct read wins.
            // This is the diagnostic for the unexplained zero described above:
            // if it appears in a log, the scan produced a size that would have
            // committed an empty file, and this is where to start.
            std::cerr << "[submit] WARNING: directory scan reported 0 bytes for '"
                      << mod_path << "' but a direct read reports " << direct_size
                      << "; using the direct size" << std::endl;
          }
          entry.size = direct_size;
        }
      }
      Longtail_Free(full_path);

      if (size_err != 0) {
        SetHandleStep(handle, message.c_str());
        handle->error = size_err;
        handle->settled = 1;
        Longtail_Free(file_infos);
        Longtail_Free(source_version_index);
        SAFE_DISPOSE_API(chunker_api);
        SAFE_DISPOSE_API(store_block_store_api);
        SAFE_DISPOSE_API(store_block_fsstore_api);
        SAFE_DISPOSE_API(file_storage_api);
        SAFE_DISPOSE_API(remote_storage_api);
        SAFE_DISPOSE_API(compression_registry);
        SAFE_DISPOSE_API(hash_registry);
        SAFE_DISPOSE_API(job_api);
        return size_err;
      }

      entry.found = true;
    }
  }

  // Assemble file_infos in original modification order
  uint32_t offset = 0;
  uint32_t file_infos_num = 0;
  for (auto& [dir, entries] : dir_to_files) {
    for (auto& entry : entries) {
      uint32_t i = entry.mod_index;
      uint32_t length = (uint32_t)strlen(Modifications[i].Path) + 1;

      file_infos->m_Sizes[file_infos_num] = entry.size;
      // The mode the file really has, so an executable stays executable
      // for teammates. The daemon passes one on Windows, which has no
      // executable bit; elsewhere it is read from the file.
      uint16_t mode = Modifications[i].Mode;
#ifndef _WIN32
      if (mode == 0) {
        mode = entry.permissions;
        if (mode == 0) {
          char* full_path = file_storage_api->ConcatPath(file_storage_api, LocalRootPath, Modifications[i].Path);
          if (full_path) {
            file_storage_api->GetPermissions(file_storage_api, full_path, &mode);
            Longtail_Free(full_path);
          }
        }
        mode &= 0777;
      }
#endif
      file_infos->m_Permissions[file_infos_num] = mode != 0 ? mode : 0644;
      file_infos->m_PathStartOffsets[file_infos_num] = offset;
      memmove(&file_infos->m_PathData[offset], Modifications[i].Path, length);
      offset += length;
      file_infos_num++;
    }
  }
  file_infos->m_PathDataSize = offset;
  file_infos->m_Count = file_infos_num;

  uint32_t CompressionType = ParseCompressionType(CompressionAlgo);

  uint32_t* tags = (uint32_t*)Longtail_Alloc(0, sizeof(uint32_t) * file_infos->m_Count);
  for (uint32_t i = 0; i < file_infos->m_Count; ++i) {
    tags[i] = CompressionType;
  }

  if (IsHandleCanceled(handle)) {
    Longtail_Free(tags);
    Longtail_Free(file_infos);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return ECANCELED;
  }

  struct Longtail_ProgressAPI* progress = MakeProgressAPI("Indexing version", handle);
  if (progress) {
    SetHandleStep(handle, "Indexing version");
    err = Longtail_CreateVersionIndex(
        file_storage_api,
        hash_api,
        chunker_api,
        job_api,
        progress,
        &cancel_api.m_API,
        cancel_token,
        LocalRootPath,
        file_infos,
        tags,
        TargetChunkSize,
        EnableMmapIndexing,
        &source_version_index);
    SAFE_DISPOSE_API(progress);
    progress = 0;
  } else {
    err = ENOMEM;
  }

  Longtail_Free(tags);
  Longtail_Free(file_infos);

  if (err) {
    SetHandleStep(handle, "Failed to create version index");
    handle->error = err;
    handle->settled = 1;
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  SetHandleStep(handle, "Getting existing content");

  // Ask the server which chunks the store already has. This used to download
  // the repo-wide store.lsi, which grows with the repo, and look them up
  // here. A server without the endpoint (404) gets the old lookup.
  struct Longtail_StoreIndex* existing_remote_store_index = 0;
  {
    const char* jwt_now = (handle->refreshedJwt[0] != '\0') ? handle->refreshedJwt : JWT;
    long status = 0;
    err = FetchExistingContent(
        BackendUrl, jwt_now,
        *source_version_index->m_HashIdentifier,
        MinBlockUsagePercent,
        *source_version_index->m_ChunkCount,
        source_version_index->m_ChunkHashes,
        handle,
        &existing_remote_store_index,
        &status);
    if (err && status == 404) {
      err = SyncGetExistingContent(
          store_block_store_api,
          *source_version_index->m_ChunkCount,
          source_version_index->m_ChunkHashes,
          MinBlockUsagePercent,
          &existing_remote_store_index);
    }
  }

  if (err) {
    SetHandleStep(handle, "Failed to get existing content");
    handle->error = err;
    handle->settled = 1;
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  SetHandleStep(handle, "Create missing store index");

  struct Longtail_StoreIndex* remote_missing_store_index;
  err = Longtail_CreateMissingContent(
      hash_api,
      existing_remote_store_index,
      source_version_index,
      TargetBlockSize,
      MaxChunksPerBlock,
      &remote_missing_store_index);

  if (err) {
    SetHandleStep(handle, "Failed to create missing store index");
    handle->error = err;
    handle->settled = 1;
    Longtail_Free(existing_remote_store_index);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  SetHandleStep(handle, "Creating store blocks");

  // Block PUTs go through a pool of upload threads, so the Longtail workers
  // keep reading and compressing while blocks are on the wire instead of
  // waiting out every round trip. Only the blocks: the queue is drained and
  // detached before anything else is written, so the version index and
  // everything after it are still sent synchronously. See upload-queue.h.
  const bool is_gateway = StorageType && strcmp(StorageType, "gateway") == 0;
  auto set_upload_queue = [&](UploadQueue* queue) {
    if (is_gateway) {
      GatewayStorageAPI_SetUploadQueue(remote_storage_api, queue);
    } else {
      S3StorageAPI_SetUploadQueue(remote_storage_api, queue);
    }
  };
  std::unique_ptr<UploadQueue> upload_queue(
      new UploadQueue(UploadQueue::ThreadsFromEnv(), UploadQueue::MaxBytesFromEnv()));
  set_upload_queue(upload_queue.get());

  progress = MakeProgressAPI("Writing blocks", handle);
  if (progress) {
    err = Longtail_WriteContent(
        file_storage_api,
        store_block_store_api,
        job_api,
        progress,
        &cancel_api.m_API,
        cancel_token,
        remote_missing_store_index,
        source_version_index,
        LocalRootPath);
    SAFE_DISPOSE_API(progress);
    progress = 0;
  } else {
    err = ENOMEM;
  }

  // Whatever happened, every queued upload finishes (or records its failure)
  // before the adapter is used synchronously again or disposed on an error
  // path below, since the queued uploads hold a pointer to it.
  SetHandleStep(handle, "Waiting for block uploads");
  upload_queue->Drain();
  set_upload_queue(nullptr);
  upload_queue.reset();

  if (err) {
    SetHandleStep(handle, "Failed to create store blocks");
    handle->error = err;
    handle->settled = 1;
    Longtail_Free(existing_remote_store_index);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  SetHandleStep(handle, "Flushing uploads");

  struct SyncFlush flushCB;
  err = SyncFlush_Init(&flushCB);
  if (err) {
    SetHandleStep(handle, "Failed create SyncFlush");
    handle->error = err;
    handle->settled = 1;
    Longtail_Free(existing_remote_store_index);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(&flushCB.m_API);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  err = Longtail_BlockStore_Flush(store_block_store_api, &flushCB.m_API);
  if (err) {
    SetHandleStep(handle, "Failed flush compression block store");
    handle->error = err;
    handle->settled = 1;
    Longtail_Free(existing_remote_store_index);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(&flushCB.m_API);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  } else {
    SyncFlush_Wait(&flushCB);
    if (flushCB.m_Err != 0) {
      SetHandleStep(handle, "Failed flush compression block store");
      handle->error = flushCB.m_Err;
      handle->settled = 1;
      Longtail_Free(existing_remote_store_index);
      Longtail_Free(source_version_index);
      SAFE_DISPOSE_API(&flushCB.m_API);
      SAFE_DISPOSE_API(chunker_api);
      SAFE_DISPOSE_API(store_block_store_api);
      SAFE_DISPOSE_API(store_block_fsstore_api);
      SAFE_DISPOSE_API(file_storage_api);
      SAFE_DISPOSE_API(remote_storage_api);
      SAFE_DISPOSE_API(compression_registry);
      SAFE_DISPOSE_API(hash_registry);
      SAFE_DISPOSE_API(job_api);
      return flushCB.m_Err;
    }
  }

  // Continue flushing: fs block store (same logical phase)

  err = SyncFlush_Init(&flushCB);
  if (err) {
    SetHandleStep(handle, "Failed create SyncFlush");
    handle->error = err;
    handle->settled = 1;
    Longtail_Free(existing_remote_store_index);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(&flushCB.m_API);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  err = Longtail_BlockStore_Flush(store_block_fsstore_api, &flushCB.m_API);
  if (err) {
    SetHandleStep(handle, "Failed flush fs block store");
    handle->error = err;
    handle->settled = 1;
    Longtail_Free(existing_remote_store_index);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(&flushCB.m_API);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  } else {
    SyncFlush_Wait(&flushCB);
    if (flushCB.m_Err != 0) {
      SetHandleStep(handle, "Failed flush fs block store");
      handle->error = flushCB.m_Err;
      handle->settled = 1;
      Longtail_Free(existing_remote_store_index);
      Longtail_Free(source_version_index);
      SAFE_DISPOSE_API(&flushCB.m_API);
      SAFE_DISPOSE_API(chunker_api);
      SAFE_DISPOSE_API(store_block_store_api);
      SAFE_DISPOSE_API(store_block_fsstore_api);
      SAFE_DISPOSE_API(file_storage_api);
      SAFE_DISPOSE_API(remote_storage_api);
      SAFE_DISPOSE_API(compression_registry);
      SAFE_DISPOSE_API(hash_registry);
      SAFE_DISPOSE_API(job_api);
      return flushCB.m_Err;
    }
  }

  // The storage adapters upload from CloseFile, which cannot return an error,
  // so Longtail reports success for a block that never reached the store. The
  // adapter keeps the truth; nothing below may run if any upload failed, least
  // of all the /submit POST that creates the changelist. See upload-status.h.
  struct UploadFailures* upload_failures =
      (StorageType && strcmp(StorageType, "gateway") == 0)
          ? GatewayStorageAPI_GetUploadFailures(remote_storage_api)
          : S3StorageAPI_GetUploadFailures(remote_storage_api);

  if (upload_failures->Any()) {
    SetHandleStep(handle, upload_failures->Describe().c_str());
    handle->error = IsHandleCanceled(handle) ? ECANCELED : EIO;
    handle->settled = 1;
    Longtail_Free(remote_missing_store_index);
    Longtail_Free(existing_remote_store_index);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return handle->error;
  }

  void* missing_store_index_buffer = 0;
  size_t missing_store_index_size;

  SetHandleStep(handle, "Finalizing version data");

  // The index is named after its own bytes, so this submit cannot land on a
  // name another submit used for different content. See version-index-io.h.
  std::string version_file_name;
  std::string target_version_index_path;
  void* version_index_buffer = 0;
  size_t version_index_size = 0;
  err = Longtail_WriteVersionIndexToBuffer(source_version_index, &version_index_buffer, &version_index_size);
  if (!err) {
    version_file_name = version_index_io::NameForContent(version_index_buffer, version_index_size);
    target_version_index_path = std::string(RemoteBasePath) + "/versions/" + version_file_name;
    err = version_index_io::WriteBuffer(
        remote_storage_api,
        target_version_index_path.c_str(),
        version_index_buffer,
        version_index_size);
    Longtail_Free(version_index_buffer);
  }

  // Longtail_WriteVersionIndex returns 0 even when the PUT failed, for the
  // same reason the block writes do.
  const bool version_index_upload_failed = !err && upload_failures->Any();
  if (version_index_upload_failed) {
    err = IsHandleCanceled(handle) ? ECANCELED : EIO;
  }

  if (err) {
    SetHandleStep(handle, version_index_upload_failed ? upload_failures->Describe().c_str() : "Failed to write version index");
    handle->error = err;
    handle->settled = 1;
    Longtail_Free(remote_missing_store_index);
    Longtail_Free(existing_remote_store_index);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  // Write store index to buffer (same logical phase as writing version index)

  err = Longtail_WriteStoreIndexToBuffer(remote_missing_store_index, &missing_store_index_buffer, &missing_store_index_size);

  if (err) {
    SetHandleStep(handle, "Failed to write missing store index to buffer");
    handle->error = err;
    handle->settled = 1;
    Longtail_Free(remote_missing_store_index);
    Longtail_Free(existing_remote_store_index);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  // The version's block map: every block holding a chunk of this version, the
  // reused ones and the ones just uploaded. The server stores it beside the
  // version index so pulls and file reads of this version can find its
  // blocks without the repo-wide store index. Not having one is not fatal;
  // readers fall back to the store index.
  void* block_map_buffer = 0;
  size_t block_map_size = 0;
  {
    struct Longtail_StoreIndex* block_map = 0;
    int map_err = Longtail_MergeStoreIndex(existing_remote_store_index, remote_missing_store_index, &block_map);
    if (!map_err) {
      map_err = Longtail_WriteStoreIndexToBuffer(block_map, &block_map_buffer, &block_map_size);
      Longtail_Free(block_map);
    }
    if (map_err) {
      std::cerr << "Could not build the block map, " << map_err << "; submitting without one" << std::endl;
      block_map_buffer = 0;
      block_map_size = 0;
    }
  }

  json payload = {
      {"apiToken", std::string(API_JWT)},
      {"branchName", std::string(BranchName)},
      {"message", std::string(Message)},
      {"modifications", json::array()},
      {"versionIndex", version_file_name},
      {"keepCheckedOut", KeepCheckedOut},
      {"workspaceId", std::string(WorkspaceId)},
      // Storage protocol 3: the server records this submit from its block
      // map and new blocks, and no longer merges store.lsi.
      {"protocol", 3}};

  if (ShelfName != nullptr) {
    payload["shelfName"] = std::string(ShelfName);
  }

  if (ArtifactForChangelistNum >= 0) {
    payload["artifactForChangelistNum"] = ArtifactForChangelistNum;
    // Which artifact set to attach to (the server requires one), and
    // whether this upload replaces that set rather than adding to it.
    if (ArtifactType != nullptr && ArtifactType[0] != '\0') {
      payload["artifactType"] = std::string(ArtifactType);
    }
    if (ArtifactReplace) {
      payload["artifactReplace"] = true;
    }
  }

  for (uint32_t i = 0; i < NumModifications; ++i) {
    payload["modifications"].push_back(json::object());
    payload["modifications"][i]["delete"] = Modifications[i].IsDelete;
    payload["modifications"][i]["path"] = std::string(Modifications[i].Path);

    if (Modifications[i].OldPath != nullptr) {
      payload["modifications"][i]["oldPath"] = std::string(Modifications[i].OldPath);
    }

    if (Modifications[i].BaseState == Checkpoint::BASE_CHANGELIST) {
      payload["modifications"][i]["baseChangelist"] = Modifications[i].BaseChangelist;
    } else if (Modifications[i].BaseState == Checkpoint::BASE_ABSENT) {
      payload["modifications"][i]["baseChangelist"] = nullptr;
    }

    if (Modifications[i].RequireBase) {
      payload["modifications"][i]["requireBase"] = true;
    }
  }

  SetHandleStep(handle, "Uploading to server");

  // The /submit POST authenticates with the storage JWT (the gateway token).
  // If a token refresh happened mid-upload, prefer the refreshed JWT.
  const char* currentJwt =
      (handle->refreshedJwt[0] != '\0') ? handle->refreshedJwt : JWT;

  // Use libcurl directly for the multipart POST
  CURL* curl = curl_easy_init();
  if (!curl) {
    SetHandleStep(handle, "Failed to initialize curl");
    handle->error = ENOMEM;
    handle->settled = 1;
    Longtail_Free(remote_missing_store_index);
    Longtail_Free(existing_remote_store_index);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return ENOMEM;
  }

  std::string response_body;
  auto write_callback = [](void* contents, size_t size, size_t nmemb, void* userp) -> size_t {
    size_t realsize = size * nmemb;
    std::string* str = static_cast<std::string*>(userp);
    str->append(static_cast<char*>(contents), realsize);
    return realsize;
  };

  // Curl upload progress callback: reports bytes uploaded to the handle
  auto progress_callback = [](void* clientp, curl_off_t dltotal, curl_off_t dlnow,
                               curl_off_t ultotal, curl_off_t ulnow) -> int {
    WrapperAsyncHandle* h = static_cast<WrapperAsyncHandle*>(clientp);
    if (ultotal > 0) {
      h->progressTotal = (uint32_t)(ultotal / 1024);
      h->progressDone = (uint32_t)(ulnow / 1024);
    }
    return h->canceled ? 1 : 0;
  };

  struct curl_slist* headers = nullptr;
  std::string authHeader = std::string("Authorization: Bearer ") + currentJwt;
  headers = curl_slist_append(headers, authHeader.c_str());
  headers = curl_slist_append(headers, "Connection: close");

  curl_mime* mime = curl_mime_init(curl);

  // Add payload part
  curl_mimepart* part = curl_mime_addpart(mime);
  std::string payload_str = payload.dump();
  curl_mime_name(part, "payload");
  curl_mime_data(part, payload_str.c_str(), payload_str.size());

  // Add storeIndex part if available
  if (missing_store_index_buffer != 0) {
    curl_mimepart* store_part = curl_mime_addpart(mime);
    curl_mime_name(store_part, "storeIndex");
    curl_mime_data(store_part, static_cast<const char*>(missing_store_index_buffer), missing_store_index_size);
    curl_mime_filename(store_part, "chunk.bin");
  }

  if (block_map_buffer != 0) {
    curl_mimepart* map_part = curl_mime_addpart(mime);
    curl_mime_name(map_part, "blockMap");
    curl_mime_data(map_part, static_cast<const char*>(block_map_buffer), block_map_size);
    curl_mime_filename(map_part, "blockmap.lsi");
  }

  std::string url = std::string(BackendUrl) + "/submit";
  curl_easy_setopt(curl, CURLOPT_URL, url.c_str());
  curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
  curl_easy_setopt(curl, CURLOPT_MIMEPOST, mime);
  curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, +write_callback);
  curl_easy_setopt(curl, CURLOPT_WRITEDATA, &response_body);
  curl_easy_setopt(curl, CURLOPT_TIMEOUT, 300L);
  curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L);
  curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, +progress_callback);
  curl_easy_setopt(curl, CURLOPT_XFERINFODATA, handle);
  curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);

  CURLcode res = curl_easy_perform(curl);
  long http_status_code = 0;
  if (res == CURLE_OK) {
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http_status_code);
  }

  curl_mime_free(mime);
  curl_slist_free_all(headers);
  curl_easy_cleanup(curl);
  if (block_map_buffer) {
    Longtail_Free(block_map_buffer);
    block_map_buffer = 0;
  }

  if (res != CURLE_OK || http_status_code != 200) {
    std::string errorMessage = "Failed to submit to backend: " + response_body;
    SetHandleStep(handle, errorMessage.c_str());
    handle->error = http_status_code > 0 ? (int)http_status_code : EIO;
    handle->settled = 1;
    Longtail_Free(remote_missing_store_index);
    Longtail_Free(existing_remote_store_index);
    Longtail_Free(source_version_index);
    SAFE_DISPOSE_API(chunker_api);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(store_block_fsstore_api);
    SAFE_DISPOSE_API(file_storage_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return handle->error;
  }

  json response_json = json::parse(response_body);
  int changelistNumber = response_json["number"].get<int>();

  json result = {
      {"changelistNumber", changelistNumber}};

  strcpy(handle->result, result.dump().c_str());

  SetHandleStep(handle, "Completed");
  handle->error = 0;
  handle->settled = 1;

  Longtail_Free(remote_missing_store_index);
  Longtail_Free(existing_remote_store_index);
  Longtail_Free(source_version_index);
  SAFE_DISPOSE_API(chunker_api);
  SAFE_DISPOSE_API(store_block_store_api);
  SAFE_DISPOSE_API(store_block_fsstore_api);
  SAFE_DISPOSE_API(file_storage_api);
  SAFE_DISPOSE_API(remote_storage_api);
  SAFE_DISPOSE_API(compression_registry);
  SAFE_DISPOSE_API(hash_registry);
  SAFE_DISPOSE_API(job_api);

  return 0;
}

DLL_EXPORT WrapperAsyncHandle*
SubmitAsync(
    const char* BranchName,
    const char* ShelfName,
    int32_t ArtifactForChangelistNum,
    const char* ArtifactType,
    bool ArtifactReplace,
    const char* Message,
    uint32_t TargetChunkSize,
    uint32_t TargetBlockSize,
    uint32_t MaxChunksPerBlock,
    uint32_t MinBlockUsagePercent,
    const char* HashingAlgo,
    const char* CompressionAlgo,
    bool EnableMmapIndexing,
    bool EnableMmapBlockStore,
    const char* LocalRootPath,
    const char* RemoteBasePath,
    const char* BackendUrl,
    const char* API_JWT,
    const char* StorageType,
    const char* GatewayUrl,
    const char* JWT,
    uint64_t JWTExpirationMs,
    const char* S3Endpoint,
    const char* S3Region,
    const char* S3Bucket,
    const char* S3AccessKeyId,
    const char* S3SecretAccessKey,
    const char* S3SessionToken,
    bool KeepCheckedOut,
    const char* WorkspaceId,
    uint32_t NumModifications,
    const Checkpoint::Modification* Modifications,
    int LogLevel = 4) {
  SetLogging(LogLevel);

  WrapperAsyncHandle* handle = (WrapperAsyncHandle*)Longtail_Alloc(0, sizeof(WrapperAsyncHandle));
  if (!handle) {
    return 0;
  }

  memset(handle, 0, sizeof(WrapperAsyncHandle));

  SetHandleStep(handle, "Initializing");

  std::thread diff_thread([=]() {
    int32_t err = SubmitSync(
        BranchName,
        ShelfName,
        ArtifactForChangelistNum,
        ArtifactType,
        ArtifactReplace,
        Message,
        TargetChunkSize,
        TargetBlockSize,
        MaxChunksPerBlock,
        MinBlockUsagePercent,
        HashingAlgo,
        CompressionAlgo,
        EnableMmapIndexing,
        EnableMmapBlockStore,
        LocalRootPath,
        RemoteBasePath,
        BackendUrl,
        API_JWT,
        StorageType,
        GatewayUrl,
        JWT,
        JWTExpirationMs,
        S3Endpoint,
        S3Region,
        S3Bucket,
        S3AccessKeyId,
        S3SecretAccessKey,
        S3SessionToken,
        KeepCheckedOut,
        WorkspaceId,
        NumModifications,
        Modifications,
        handle);

    if (err) {
      std::cerr << "Failed to commit, " << err << ": " << handle->currentStep << std::endl;
    }

    // Last touch of the handle: the poller may free it from here on. See
    // wrapper-handle.h.
    handle->completed = 1;
  });

  diff_thread.detach();

  return handle;
}
