// Node.js N-API addon that statically links the LongtailWrapper C++ code
// and the Longtail C library. No external DLLs needed at runtime.

#include <napi.h>

#include <cstring>
#include <deque>
#include <string>
#include <vector>

// Include the wrapper's main header, which gives us struct definitions
// (WrapperAsyncHandle, ReadFileAsyncHandle, Checkpoint::Modification)
// plus DLL_EXPORT macro and utility function declarations.
#include "main.h"

// --------------------------------------------------------------------------
// Forward declarations for DLL_EXPORT functions defined in the wrapper
// .cpp files (compiled directly into this addon).
// These are extern "C" because DLL_EXPORT expands to extern "C" [dllexport].
// --------------------------------------------------------------------------

extern "C" {
WrapperAsyncHandle* SubmitAsync(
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
    int LogLevel);

void FreeHandle(WrapperAsyncHandle* handle);

WrapperAsyncHandle* StoreBlockMapAsync(
    const char* RemoteBasePath,
    const char* StorageType,
    const char* LocalStoragePath,
    const char* S3Endpoint,
    const char* S3Region,
    const char* S3Bucket,
    const char* S3AccessKeyId,
    const char* S3SecretAccessKey,
    const char* S3SessionToken,
    const char* VersionIndexName,
    const void* BlockMapBuffer,
    size_t BlockMapSize,
    int LogLevel);

WrapperAsyncHandle* PullAsync(
    const char* VersionIndex,
    bool EnableMmapIndexing,
    bool EnableMmapBlockStore,
    const char* LocalRootPath,
    const char* RemoteBasePath,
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
    const char* CachePath,
    const char* const* IncludePaths,
    uint32_t NumIncludePaths,
    int LogLevel);

WrapperAsyncHandle* PullSelectionAsync(
    const char* const* Sources,
    uint32_t NumSources,
    const char* const* SelectionPaths,
    const uint32_t* SelectionSources,
    uint32_t NumSelections,
    bool EnableMmapIndexing,
    bool EnableMmapBlockStore,
    const char* LocalRootPath,
    const char* RemoteBasePath,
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
    const char* CachePath,
    int LogLevel);

struct IndexCache;
IndexCache* IndexCache_Create();
void IndexCache_Free(IndexCache* cache);
int IndexCache_Add(IndexCache* cache, const void* buffer, size_t size, uint32_t* out_blocks_added, uint32_t* out_chunks_added);
int IndexCache_Query(IndexCache* cache, const uint64_t* chunks, uint32_t chunk_count, uint32_t min_block_usage_percent, void** out_buffer, size_t* out_size);
int IndexCache_Serialize(IndexCache* cache, void** out_buffer, size_t* out_size);
void IndexCache_Stats(IndexCache* cache, uint32_t* out_blocks, uint32_t* out_chunks);
void IndexCache_Quarantine(IndexCache* cache, uint64_t block_hash);
bool Wrapper_ParseBlockHash(const char* text, uint64_t* out_hash);
int Wrapper_CheckBlockData(uint32_t expected_hash_identifier, uint64_t block_hash, const void* data, size_t size, char* out_problem, size_t problem_capacity);
int Wrapper_GetExistingStoreIndex(const void* store_index_buffer, size_t store_index_size, const uint64_t* chunks, uint32_t chunk_count, uint32_t min_block_usage_percent, void** out_buffer, size_t* out_size);
void Wrapper_FreeBuffer(void* buffer);
int Wrapper_VersionIndexChunkHashes(const void* version_index_buffer, size_t version_index_size, void** out_buffer, size_t* out_size);

ReadFileAsyncHandle* ReadFileFromVersionAsync(
    const char* FilePath,
    const char* VersionIndexName,
    const char* RemoteBasePath,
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
    int LogLevel);

void FreeReadFileHandle(ReadFileAsyncHandle* handle);
void* GetReadFileData(ReadFileAsyncHandle* handle);
uint64_t GetReadFileSize(ReadFileAsyncHandle* handle);
}

// --------------------------------------------------------------------------
// HandleContext: holds native handle + keeps string/modification data alive
// until the async operation completes and freeHandle is called from JS.
// --------------------------------------------------------------------------

struct HandleContext {
  void* nativeHandle = nullptr;
  bool isReadFileHandle = false;
  bool freed = false;

  // String storage: keeps c_str() pointers valid for the lifetime of the
  // detached thread inside the wrapper's *Async functions.
  // Uses deque instead of vector because deque::push_back does NOT
  // invalidate references to existing elements (vector would reallocate
  // and invalidate all prior c_str() pointers).
  std::deque<std::string> strings;

  // Modification structs for SubmitAsync
  std::vector<Checkpoint::Modification> modifications;

  // Include-rule pointers for PullAsync; the strings themselves live in
  // `strings` above.
  std::vector<const char*> includePaths;

  // Buffer data for StoreBlockMapAsync
  std::vector<uint8_t> bufferData;

  void Free() {
    if (freed || !nativeHandle) return;
    freed = true;
    if (isReadFileHandle) {
      ::FreeReadFileHandle(static_cast<ReadFileAsyncHandle*>(nativeHandle));
    } else {
      ::FreeHandle(static_cast<WrapperAsyncHandle*>(nativeHandle));
    }
    nativeHandle = nullptr;
  }

  ~HandleContext() {
    Free();
  }
};

// GC weak-ref clean-up so native memory is freed if JS drops the handle.
static void ContextCleanup(Napi::Env /*env*/, HandleContext* ctx) {
  delete ctx;
}

// --------------------------------------------------------------------------
// Helper: add a string to context, return stable c_str() pointer
// --------------------------------------------------------------------------
static const char* StoreString(HandleContext* ctx, const std::string& s) {
  ctx->strings.push_back(s);
  return ctx->strings.back().c_str();
}

// Optional string option: returns the stored value if present, else `def`.
static const char* OptStr(HandleContext* ctx, const Napi::Object& opts,
                          const char* key, const char* def) {
  Napi::Value val = opts.Get(key);
  if (val.IsString()) {
    return StoreString(ctx, val.As<Napi::String>().Utf8Value());
  }
  return def;
}

// --------------------------------------------------------------------------
// submitAsync(options: object): External<HandleContext>
// --------------------------------------------------------------------------
static Napi::Value NapiSubmitAsync(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsObject()) {
    Napi::TypeError::New(env, "Expected options object").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  Napi::Object opts = info[0].As<Napi::Object>();
  auto* ctx = new HandleContext();

  const char* branchName = StoreString(ctx, opts.Get("branchName").As<Napi::String>().Utf8Value());
  const char* shelfName = nullptr;
  {
    Napi::Value val = opts.Get("shelfName");
    if (val.IsString()) {
      shelfName = StoreString(ctx, val.As<Napi::String>().Utf8Value());
    }
  }
  int32_t artifactForChangelistNum = -1;
  {
    Napi::Value val = opts.Get("artifactForChangelistNum");
    if (val.IsNumber()) {
      artifactForChangelistNum = val.As<Napi::Number>().Int32Value();
    }
  }
  const char* artifactType = OptStr(ctx, opts, "artifactType", nullptr);
  bool artifactReplace = false;
  {
    Napi::Value val = opts.Get("artifactReplace");
    artifactReplace = val.IsBoolean() && val.As<Napi::Boolean>().Value();
  }
  const char* message = StoreString(ctx, opts.Get("message").As<Napi::String>().Utf8Value());
  uint32_t targetChunkSize = opts.Get("targetChunkSize").As<Napi::Number>().Uint32Value();
  uint32_t targetBlockSize = opts.Get("targetBlockSize").As<Napi::Number>().Uint32Value();
  uint32_t maxChunksPerBlock = opts.Get("maxChunksPerBlock").As<Napi::Number>().Uint32Value();
  uint32_t minBlockUsagePercent = opts.Get("minBlockUsagePercent").As<Napi::Number>().Uint32Value();
  const char* hashingAlgo = StoreString(ctx, opts.Get("hashingAlgo").As<Napi::String>().Utf8Value());
  const char* compressionAlgo = StoreString(ctx, opts.Get("compressionAlgo").As<Napi::String>().Utf8Value());
  bool enableMmapIndexing = opts.Get("enableMmapIndexing").As<Napi::Boolean>().Value();
  bool enableMmapBlockStore = opts.Get("enableMmapBlockStore").As<Napi::Boolean>().Value();
  const char* localRootPath = StoreString(ctx, opts.Get("localRootPath").As<Napi::String>().Utf8Value());
  const char* remoteBasePath = StoreString(ctx, opts.Get("remoteBasePath").As<Napi::String>().Utf8Value());
  const char* backendUrl = StoreString(ctx, opts.Get("backendUrl").As<Napi::String>().Utf8Value());
  const char* jwt = StoreString(ctx, opts.Get("jwt").As<Napi::String>().Utf8Value());
  uint64_t jwtExpirationMs = static_cast<uint64_t>(opts.Get("jwtExpirationMs").As<Napi::Number>().Int64Value());
  const char* apiJwt = StoreString(ctx, opts.Get("apiJwt").As<Napi::String>().Utf8Value());
  const char* storageType = OptStr(ctx, opts, "storageType", "gateway");
  const char* gatewayUrl = OptStr(ctx, opts, "gatewayUrl", "");
  const char* s3Endpoint = OptStr(ctx, opts, "s3Endpoint", "");
  const char* s3Region = OptStr(ctx, opts, "s3Region", "");
  const char* s3Bucket = OptStr(ctx, opts, "s3Bucket", "");
  const char* s3AccessKeyId = OptStr(ctx, opts, "s3AccessKeyId", "");
  const char* s3SecretAccessKey = OptStr(ctx, opts, "s3SecretAccessKey", "");
  const char* s3SessionToken = OptStr(ctx, opts, "s3SessionToken", "");
  bool keepCheckedOut = opts.Get("keepCheckedOut").As<Napi::Boolean>().Value();
  const char* workspaceId = StoreString(ctx, opts.Get("workspaceId").As<Napi::String>().Utf8Value());
  int logLevel = opts.Get("logLevel").As<Napi::Number>().Int32Value();

  // Build modifications array
  Napi::Array modsArray = opts.Get("modifications").As<Napi::Array>();
  uint32_t numMods = modsArray.Length();

  ctx->modifications.resize(numMods);
  for (uint32_t i = 0; i < numMods; ++i) {
    Napi::Object mod = modsArray.Get(i).As<Napi::Object>();

    ctx->modifications[i].IsDelete = mod.Get("delete").As<Napi::Boolean>().Value();
    ctx->modifications[i].Path = StoreString(ctx, mod.Get("path").As<Napi::String>().Utf8Value());

    Napi::Value oldPathVal = mod.Get("oldPath");
    if (oldPathVal.IsString()) {
      ctx->modifications[i].OldPath = StoreString(ctx, oldPathVal.As<Napi::String>().Utf8Value());
    } else {
      ctx->modifications[i].OldPath = nullptr;
    }

    Napi::Value requireBaseVal = mod.Get("requireBase");
    ctx->modifications[i].RequireBase =
        requireBaseVal.IsBoolean() && requireBaseVal.As<Napi::Boolean>().Value();

    Napi::Value modeVal = mod.Get("mode");
    ctx->modifications[i].Mode =
        modeVal.IsNumber() ? static_cast<uint16_t>(modeVal.As<Napi::Number>().Uint32Value() & 07777) : 0;

    // baseChangelist: a number, null (the file is new to the branch), or
    // absent (unspecified, not checked).
    Napi::Value baseVal = mod.Get("baseChangelist");
    if (baseVal.IsNumber()) {
      ctx->modifications[i].BaseState = Checkpoint::BASE_CHANGELIST;
      ctx->modifications[i].BaseChangelist = baseVal.As<Napi::Number>().Int64Value();
    } else if (baseVal.IsNull()) {
      ctx->modifications[i].BaseState = Checkpoint::BASE_ABSENT;
      ctx->modifications[i].BaseChangelist = 0;
    } else {
      ctx->modifications[i].BaseState = Checkpoint::BASE_UNSPECIFIED;
      ctx->modifications[i].BaseChangelist = 0;
    }
  }

  WrapperAsyncHandle* handle = ::SubmitAsync(
      branchName, shelfName, artifactForChangelistNum, artifactType,
      artifactReplace, message,
      targetChunkSize, targetBlockSize, maxChunksPerBlock, minBlockUsagePercent,
      hashingAlgo, compressionAlgo,
      enableMmapIndexing, enableMmapBlockStore,
      localRootPath, remoteBasePath, backendUrl, apiJwt,
      storageType, gatewayUrl, jwt, jwtExpirationMs,
      s3Endpoint, s3Region, s3Bucket, s3AccessKeyId, s3SecretAccessKey, s3SessionToken,
      keepCheckedOut, workspaceId,
      numMods, ctx->modifications.data(),
      logLevel);

  if (!handle) {
    delete ctx;
    Napi::Error::New(env, "SubmitAsync returned null handle").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  ctx->nativeHandle = handle;
  ctx->isReadFileHandle = false;

  return Napi::External<HandleContext>::New(env, ctx, ContextCleanup);
}

// --------------------------------------------------------------------------
// pullAsync(options: object): External<HandleContext>
// --------------------------------------------------------------------------
static Napi::Value NapiPullAsync(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsObject()) {
    Napi::TypeError::New(env, "Expected options object").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  Napi::Object opts = info[0].As<Napi::Object>();
  auto* ctx = new HandleContext();

  const char* versionIndex = StoreString(ctx, opts.Get("versionIndex").As<Napi::String>().Utf8Value());
  bool enableMmapIndexing = opts.Get("enableMmapIndexing").As<Napi::Boolean>().Value();
  bool enableMmapBlockStore = opts.Get("enableMmapBlockStore").As<Napi::Boolean>().Value();
  const char* localRootPath = StoreString(ctx, opts.Get("localRootPath").As<Napi::String>().Utf8Value());
  const char* remoteBasePath = StoreString(ctx, opts.Get("remoteBasePath").As<Napi::String>().Utf8Value());
  const char* jwt = StoreString(ctx, opts.Get("jwt").As<Napi::String>().Utf8Value());
  uint64_t jwtExpirationMs = static_cast<uint64_t>(opts.Get("jwtExpirationMs").As<Napi::Number>().Int64Value());
  const char* storageType = OptStr(ctx, opts, "storageType", "gateway");
  const char* gatewayUrl = OptStr(ctx, opts, "gatewayUrl", "");
  const char* s3Endpoint = OptStr(ctx, opts, "s3Endpoint", "");
  const char* s3Region = OptStr(ctx, opts, "s3Region", "");
  const char* s3Bucket = OptStr(ctx, opts, "s3Bucket", "");
  const char* s3AccessKeyId = OptStr(ctx, opts, "s3AccessKeyId", "");
  const char* s3SecretAccessKey = OptStr(ctx, opts, "s3SecretAccessKey", "");
  const char* s3SessionToken = OptStr(ctx, opts, "s3SessionToken", "");
  int logLevel = opts.Get("logLevel").As<Napi::Number>().Int32Value();
  const char* cachePath = OptStr(ctx, opts, "cachePath", nullptr);

  // Optional gitignore-style include rules. PullAsync compiles these into a
  // Checkpoint::PathFilter before it spawns its worker thread, so the pointers
  // below only need to stay valid for the duration of this call; they live on
  // `ctx` anyway, like every other string argument.
  ctx->includePaths.clear();
  Napi::Value includePathsVal = opts.Get("includePaths");
  if (includePathsVal.IsArray()) {
    Napi::Array includePathsArray = includePathsVal.As<Napi::Array>();
    const uint32_t numIncludePaths = includePathsArray.Length();
    ctx->includePaths.reserve(numIncludePaths);
    for (uint32_t i = 0; i < numIncludePaths; ++i) {
      Napi::Value entry = includePathsArray.Get(i);
      if (!entry.IsString()) {
        continue;
      }
      ctx->includePaths.push_back(
          StoreString(ctx, entry.As<Napi::String>().Utf8Value()));
    }
  }

  WrapperAsyncHandle* handle = ::PullAsync(
      versionIndex,
      enableMmapIndexing, enableMmapBlockStore,
      localRootPath, remoteBasePath,
      storageType, gatewayUrl, jwt, jwtExpirationMs,
      s3Endpoint, s3Region, s3Bucket, s3AccessKeyId, s3SecretAccessKey, s3SessionToken,
      cachePath,
      ctx->includePaths.empty() ? nullptr : ctx->includePaths.data(),
      static_cast<uint32_t>(ctx->includePaths.size()),
      logLevel);

  if (!handle) {
    delete ctx;
    Napi::Error::New(env, "PullAsync returned null handle").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  ctx->nativeHandle = handle;
  ctx->isReadFileHandle = false;

  return Napi::External<HandleContext>::New(env, ctx, ContextCleanup);
}

// --------------------------------------------------------------------------
// Index cache: the core server's in-memory dedup index for one repo. All
// synchronous; see index-cache.cpp.
// --------------------------------------------------------------------------
static std::vector<uint64_t> HashesFromBuffer(const Napi::Buffer<uint8_t>& buf) {
  std::vector<uint64_t> hashes(buf.Length() / 8);
  if (!hashes.empty()) memcpy(hashes.data(), buf.Data(), hashes.size() * 8);
  return hashes;
}

static Napi::Value BufferResult(Napi::Env env, int err, void* data, size_t size, const char* what) {
  if (err) {
    if (data) Wrapper_FreeBuffer(data);
    Napi::Error::New(env, std::string(what) + " failed with error " + std::to_string(err)).ThrowAsJavaScriptException();
    return env.Undefined();
  }
  Napi::Buffer<uint8_t> out = Napi::Buffer<uint8_t>::Copy(env, static_cast<uint8_t*>(data), size);
  Wrapper_FreeBuffer(data);
  return out;
}

static Napi::Value NapiIndexCacheCreate(const Napi::CallbackInfo& info) {
  IndexCache* cache = IndexCache_Create();
  return Napi::External<IndexCache>::New(info.Env(), cache, [](Napi::Env, IndexCache* c) { IndexCache_Free(c); });
}

static Napi::Value NapiIndexCacheAdd(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  IndexCache* cache = info[0].As<Napi::External<IndexCache>>().Data();
  Napi::Buffer<uint8_t> buf = info[1].As<Napi::Buffer<uint8_t>>();
  uint32_t blocks = 0, chunks = 0;
  int err = IndexCache_Add(cache, buf.Data(), buf.Length(), &blocks, &chunks);
  if (err) {
    Napi::Error::New(env, "indexCacheAdd failed with error " + std::to_string(err)).ThrowAsJavaScriptException();
    return env.Undefined();
  }
  Napi::Object out = Napi::Object::New(env);
  out.Set("blocksAdded", blocks);
  out.Set("chunksAdded", chunks);
  return out;
}

static Napi::Value NapiIndexCacheQuery(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  IndexCache* cache = info[0].As<Napi::External<IndexCache>>().Data();
  std::vector<uint64_t> hashes = HashesFromBuffer(info[1].As<Napi::Buffer<uint8_t>>());
  uint32_t minUsage = info[2].As<Napi::Number>().Uint32Value();
  void* data = nullptr;
  size_t size = 0;
  int err = IndexCache_Query(cache, hashes.data(), (uint32_t)hashes.size(), minUsage, &data, &size);
  return BufferResult(env, err, data, size, "indexCacheQuery");
}

static Napi::Value NapiIndexCacheSerialize(const Napi::CallbackInfo& info) {
  IndexCache* cache = info[0].As<Napi::External<IndexCache>>().Data();
  void* data = nullptr;
  size_t size = 0;
  int err = IndexCache_Serialize(cache, &data, &size);
  return BufferResult(info.Env(), err, data, size, "indexCacheSerialize");
}

static Napi::Value NapiIndexCacheStats(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  IndexCache* cache = info[0].As<Napi::External<IndexCache>>().Data();
  uint32_t blocks = 0, chunks = 0;
  IndexCache_Stats(cache, &blocks, &chunks);
  Napi::Object out = Napi::Object::New(env);
  out.Set("blocks", blocks);
  out.Set("chunks", chunks);
  return out;
}

// Block hashes cross into JS as "0x" and 16 hex digits, the way block file
// names spell them.
static bool BlockHashArg(Napi::Env env, const Napi::Value& value, uint64_t* out_hash) {
  if (value.IsString() && Wrapper_ParseBlockHash(value.As<Napi::String>().Utf8Value().c_str(), out_hash)) {
    return true;
  }
  Napi::TypeError::New(env, "Expected a block hash like 0x0123456789abcdef").ThrowAsJavaScriptException();
  return false;
}

static Napi::Value NapiIndexCacheQuarantine(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  IndexCache* cache = info[0].As<Napi::External<IndexCache>>().Data();
  uint64_t block_hash = 0;
  if (!BlockHashArg(env, info[1], &block_hash)) return env.Undefined();
  IndexCache_Quarantine(cache, block_hash);
  return env.Undefined();
}

// checkBlockData(blockHash, data, hashIdentifier): null for a sound block,
// otherwise what is wrong with it. hashIdentifier is the repo's hash type (0
// for the block header's own). Synchronous; one block at a time.
static Napi::Value NapiCheckBlockData(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  uint64_t block_hash = 0;
  if (!BlockHashArg(env, info[0], &block_hash)) return env.Undefined();
  if (info.Length() < 2 || !info[1].IsBuffer()) {
    Napi::TypeError::New(env, "Expected the block file as a Buffer").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  Napi::Buffer<uint8_t> data = info[1].As<Napi::Buffer<uint8_t>>();
  const uint32_t hash_identifier =
      info.Length() > 2 && info[2].IsNumber() ? info[2].As<Napi::Number>().Uint32Value() : 0;
  char problem[256];
  int result = Wrapper_CheckBlockData(hash_identifier, block_hash, data.Data(), data.Length(), problem, sizeof(problem));
  if (result == 0) return env.Null();
  if (result == 1) return Napi::String::New(env, problem);
  Napi::Error::New(env, "checkBlockData failed with error " + std::to_string(result)).ThrowAsJavaScriptException();
  return env.Undefined();
}

static Napi::Value NapiVersionIndexChunkHashes(const Napi::CallbackInfo& info) {
  Napi::Buffer<uint8_t> vi = info[0].As<Napi::Buffer<uint8_t>>();
  void* data = nullptr;
  size_t size = 0;
  int err = Wrapper_VersionIndexChunkHashes(vi.Data(), vi.Length(), &data, &size);
  return BufferResult(info.Env(), err, data, size, "versionIndexChunkHashes");
}

static Napi::Value NapiGetExistingStoreIndex(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Buffer<uint8_t> index = info[0].As<Napi::Buffer<uint8_t>>();
  std::vector<uint64_t> hashes = HashesFromBuffer(info[1].As<Napi::Buffer<uint8_t>>());
  uint32_t minUsage = info[2].As<Napi::Number>().Uint32Value();
  void* data = nullptr;
  size_t size = 0;
  int err = Wrapper_GetExistingStoreIndex(index.Data(), index.Length(), hashes.data(), (uint32_t)hashes.size(), minUsage, &data, &size);
  return BufferResult(env, err, data, size, "getExistingStoreIndex");
}

// --------------------------------------------------------------------------
// filterPaths(includeRules: string[], paths: string[]): boolean[]
// --------------------------------------------------------------------------
// Synchronous: whether each path passes the include rules, by the same
// matcher the native pull uses, so callers can decide in advance which paths
// a pull will write.
static Napi::Value NapiFilterPaths(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsArray() || !info[1].IsArray()) {
    Napi::TypeError::New(env, "Expected (includeRules: string[], paths: string[])").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  Napi::Array rulesArray = info[0].As<Napi::Array>();
  std::vector<std::string> rules;
  for (uint32_t i = 0; i < rulesArray.Length(); ++i) {
    rules.push_back(rulesArray.Get(i).As<Napi::String>().Utf8Value());
  }
  std::vector<const char*> rulePtrs;
  for (const auto& r : rules) rulePtrs.push_back(r.c_str());
  Checkpoint::PathFilter filter(rulePtrs.empty() ? nullptr : rulePtrs.data(), static_cast<uint32_t>(rulePtrs.size()));

  Napi::Array paths = info[1].As<Napi::Array>();
  Napi::Array out = Napi::Array::New(env, paths.Length());
  for (uint32_t i = 0; i < paths.Length(); ++i) {
    const std::string path = paths.Get(i).As<Napi::String>().Utf8Value();
    out.Set(i, Napi::Boolean::New(env, filter.IsNoOp() || filter.Includes(path.c_str())));
  }
  return out;
}

// --------------------------------------------------------------------------
// pullSelectionAsync(options: object): External<HandleContext>
// --------------------------------------------------------------------------
static Napi::Value NapiPullSelectionAsync(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsObject()) {
    Napi::TypeError::New(env, "Expected options object").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  Napi::Object opts = info[0].As<Napi::Object>();
  auto* ctx = new HandleContext();

  // The wrapper copies these arrays before returning, so pointers into ctx
  // only need to live for the call; they live on ctx anyway.
  std::vector<const char*> sources;
  Napi::Array sourcesArray = opts.Get("sources").As<Napi::Array>();
  for (uint32_t i = 0; i < sourcesArray.Length(); ++i) {
    sources.push_back(StoreString(ctx, sourcesArray.Get(i).As<Napi::String>().Utf8Value()));
  }
  std::vector<const char*> selectionPaths;
  std::vector<uint32_t> selectionSources;
  Napi::Array pathsArray = opts.Get("selectionPaths").As<Napi::Array>();
  Napi::Array sourceIndexArray = opts.Get("selectionSources").As<Napi::Array>();
  if (pathsArray.Length() != sourceIndexArray.Length()) {
    delete ctx;
    Napi::TypeError::New(env, "selectionPaths and selectionSources must have the same length").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  for (uint32_t i = 0; i < pathsArray.Length(); ++i) {
    selectionPaths.push_back(StoreString(ctx, pathsArray.Get(i).As<Napi::String>().Utf8Value()));
    selectionSources.push_back(sourceIndexArray.Get(i).As<Napi::Number>().Uint32Value());
  }

  bool enableMmapIndexing = opts.Get("enableMmapIndexing").As<Napi::Boolean>().Value();
  bool enableMmapBlockStore = opts.Get("enableMmapBlockStore").As<Napi::Boolean>().Value();
  const char* localRootPath = StoreString(ctx, opts.Get("localRootPath").As<Napi::String>().Utf8Value());
  const char* remoteBasePath = StoreString(ctx, opts.Get("remoteBasePath").As<Napi::String>().Utf8Value());
  const char* jwt = StoreString(ctx, opts.Get("jwt").As<Napi::String>().Utf8Value());
  uint64_t jwtExpirationMs = static_cast<uint64_t>(opts.Get("jwtExpirationMs").As<Napi::Number>().Int64Value());
  const char* storageType = OptStr(ctx, opts, "storageType", "gateway");
  const char* gatewayUrl = OptStr(ctx, opts, "gatewayUrl", "");
  const char* s3Endpoint = OptStr(ctx, opts, "s3Endpoint", "");
  const char* s3Region = OptStr(ctx, opts, "s3Region", "");
  const char* s3Bucket = OptStr(ctx, opts, "s3Bucket", "");
  const char* s3AccessKeyId = OptStr(ctx, opts, "s3AccessKeyId", "");
  const char* s3SecretAccessKey = OptStr(ctx, opts, "s3SecretAccessKey", "");
  const char* s3SessionToken = OptStr(ctx, opts, "s3SessionToken", "");
  int logLevel = opts.Get("logLevel").As<Napi::Number>().Int32Value();
  const char* cachePath = OptStr(ctx, opts, "cachePath", nullptr);

  WrapperAsyncHandle* handle = ::PullSelectionAsync(
      sources.data(), static_cast<uint32_t>(sources.size()),
      selectionPaths.data(), selectionSources.data(), static_cast<uint32_t>(selectionPaths.size()),
      enableMmapIndexing, enableMmapBlockStore,
      localRootPath, remoteBasePath,
      storageType, gatewayUrl, jwt, jwtExpirationMs,
      s3Endpoint, s3Region, s3Bucket, s3AccessKeyId, s3SecretAccessKey, s3SessionToken,
      cachePath,
      logLevel);

  if (!handle) {
    delete ctx;
    Napi::Error::New(env, "PullSelectionAsync returned null handle").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  ctx->nativeHandle = handle;
  ctx->isReadFileHandle = false;

  return Napi::External<HandleContext>::New(env, ctx, ContextCleanup);
}

// --------------------------------------------------------------------------
// storeBlockMapAsync(options: object): External<HandleContext>
// --------------------------------------------------------------------------
static Napi::Value NapiStoreBlockMapAsync(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsObject()) {
    Napi::TypeError::New(env, "Expected options object").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  Napi::Object opts = info[0].As<Napi::Object>();
  auto* ctx = new HandleContext();

  const char* remoteBasePath = StoreString(ctx, opts.Get("remoteBasePath").As<Napi::String>().Utf8Value());
  // Server side: storageType is "local" or "s3" (never "gateway").
  const char* storageType = OptStr(ctx, opts, "storageType", "local");
  const char* localStoragePath = OptStr(ctx, opts, "localStoragePath", "");
  const char* s3Endpoint = OptStr(ctx, opts, "s3Endpoint", "");
  const char* s3Region = OptStr(ctx, opts, "s3Region", "");
  const char* s3Bucket = OptStr(ctx, opts, "s3Bucket", "");
  const char* s3AccessKeyId = OptStr(ctx, opts, "s3AccessKeyId", "");
  const char* s3SecretAccessKey = OptStr(ctx, opts, "s3SecretAccessKey", "");
  const char* s3SessionToken = OptStr(ctx, opts, "s3SessionToken", "");
  const char* versionIndexName = StoreString(ctx, opts.Get("versionIndex").As<Napi::String>().Utf8Value());
  int logLevel = opts.Get("logLevel").As<Napi::Number>().Int32Value();

  Napi::Buffer<uint8_t> blockMapBuf = opts.Get("blockMapBuffer").As<Napi::Buffer<uint8_t>>();
  ctx->bufferData.assign(blockMapBuf.Data(), blockMapBuf.Data() + blockMapBuf.Length());

  WrapperAsyncHandle* handle = ::StoreBlockMapAsync(
      remoteBasePath,
      storageType, localStoragePath,
      s3Endpoint, s3Region, s3Bucket, s3AccessKeyId, s3SecretAccessKey, s3SessionToken,
      versionIndexName,
      ctx->bufferData.data(),
      ctx->bufferData.size(),
      logLevel);

  if (!handle) {
    delete ctx;
    Napi::Error::New(env, "StoreBlockMapAsync returned null handle").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  ctx->nativeHandle = handle;
  ctx->isReadFileHandle = false;

  return Napi::External<HandleContext>::New(env, ctx, ContextCleanup);
}

// --------------------------------------------------------------------------
// readFileFromVersionAsync(options: object): External<HandleContext>
// --------------------------------------------------------------------------
static Napi::Value NapiReadFileFromVersionAsync(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsObject()) {
    Napi::TypeError::New(env, "Expected options object").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  Napi::Object opts = info[0].As<Napi::Object>();
  auto* ctx = new HandleContext();

  const char* filePath = StoreString(ctx, opts.Get("filePath").As<Napi::String>().Utf8Value());
  const char* versionIndexName = StoreString(ctx, opts.Get("versionIndexName").As<Napi::String>().Utf8Value());
  const char* remoteBasePath = StoreString(ctx, opts.Get("remoteBasePath").As<Napi::String>().Utf8Value());
  const char* jwt = StoreString(ctx, opts.Get("jwt").As<Napi::String>().Utf8Value());
  uint64_t jwtExpirationMs = static_cast<uint64_t>(opts.Get("jwtExpirationMs").As<Napi::Number>().Int64Value());
  const char* storageType = OptStr(ctx, opts, "storageType", "gateway");
  const char* gatewayUrl = OptStr(ctx, opts, "gatewayUrl", "");
  const char* s3Endpoint = OptStr(ctx, opts, "s3Endpoint", "");
  const char* s3Region = OptStr(ctx, opts, "s3Region", "");
  const char* s3Bucket = OptStr(ctx, opts, "s3Bucket", "");
  const char* s3AccessKeyId = OptStr(ctx, opts, "s3AccessKeyId", "");
  const char* s3SecretAccessKey = OptStr(ctx, opts, "s3SecretAccessKey", "");
  const char* s3SessionToken = OptStr(ctx, opts, "s3SessionToken", "");
  int logLevel = opts.Get("logLevel").As<Napi::Number>().Int32Value();

  ReadFileAsyncHandle* handle = ::ReadFileFromVersionAsync(
      filePath, versionIndexName, remoteBasePath,
      storageType, gatewayUrl, jwt, jwtExpirationMs,
      s3Endpoint, s3Region, s3Bucket, s3AccessKeyId, s3SecretAccessKey, s3SessionToken,
      logLevel);

  if (!handle) {
    delete ctx;
    Napi::Error::New(env, "ReadFileFromVersionAsync returned null handle")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  ctx->nativeHandle = handle;
  ctx->isReadFileHandle = true;

  return Napi::External<HandleContext>::New(env, ctx, ContextCleanup);
}

// --------------------------------------------------------------------------
// getHandleStatus(handle): { currentStep, changingStep, canceled, completed, error }
// --------------------------------------------------------------------------
static Napi::Value NapiGetHandleStatus(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsExternal()) {
    Napi::TypeError::New(env, "Expected handle (External) argument")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  auto* ctx = info[0].As<Napi::External<HandleContext>>().Data();
  if (!ctx || !ctx->nativeHandle || ctx->freed) {
    Napi::Error::New(env, "Handle is invalid or already freed")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  WrapperAsyncHandle* handle;
  if (ctx->isReadFileHandle) {
    handle = &static_cast<ReadFileAsyncHandle*>(ctx->nativeHandle)->base;
  } else {
    handle = static_cast<WrapperAsyncHandle*>(ctx->nativeHandle);
  }

  Napi::Object result = Napi::Object::New(env);

  std::string step(handle->currentStep, strnlen(handle->currentStep, 256));
  result.Set("currentStep", Napi::String::New(env, step));
  result.Set("changingStep", Napi::Boolean::New(env, handle->changingStep != 0));
  result.Set("canceled", Napi::Boolean::New(env, handle->canceled != 0));
  result.Set("completed", Napi::Boolean::New(env, handle->completed != 0));
  result.Set("error", Napi::Number::New(env, handle->error));
  result.Set("progressTotal", Napi::Number::New(env, handle->progressTotal));
  result.Set("progressDone", Napi::Number::New(env, handle->progressDone));
  result.Set("needsTokenRefresh", Napi::Boolean::New(env, handle->needsTokenRefresh != 0));
  // Set when a read found a block in storage that does not match its hashes.
  std::string damaged(handle->damagedBlock, strnlen(handle->damagedBlock, sizeof(handle->damagedBlock)));
  result.Set("damagedBlock", damaged.empty() ? env.Null() : Napi::String::New(env, damaged));

  return result;
}

// --------------------------------------------------------------------------
// getHandleResult(handle): object | null
// --------------------------------------------------------------------------
static Napi::Value NapiGetHandleResult(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsExternal()) {
    Napi::TypeError::New(env, "Expected handle (External) argument")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  auto* ctx = info[0].As<Napi::External<HandleContext>>().Data();
  if (!ctx || !ctx->nativeHandle || ctx->freed) {
    Napi::Error::New(env, "Handle is invalid or already freed")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  WrapperAsyncHandle* handle;
  if (ctx->isReadFileHandle) {
    handle = &static_cast<ReadFileAsyncHandle*>(ctx->nativeHandle)->base;
  } else {
    handle = static_cast<WrapperAsyncHandle*>(ctx->nativeHandle);
  }

  std::string resultStr(handle->result, strnlen(handle->result, 2048));

  if (resultStr.empty() || resultStr[0] != '{') {
    return env.Null();
  }

  // Parse JSON via JS JSON.parse
  Napi::Object json = env.Global().Get("JSON").As<Napi::Object>();
  Napi::Function parse = json.Get("parse").As<Napi::Function>();
  return parse.Call(json, {Napi::String::New(env, resultStr)});
}

// --------------------------------------------------------------------------
// cancelHandle(handle): void
// --------------------------------------------------------------------------
static Napi::Value NapiCancelHandle(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsExternal()) {
    Napi::TypeError::New(env, "Expected handle (External) argument")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  auto* ctx = info[0].As<Napi::External<HandleContext>>().Data();
  if (!ctx || !ctx->nativeHandle || ctx->freed) {
    return env.Undefined();
  }

  WrapperAsyncHandle* handle;
  if (ctx->isReadFileHandle) {
    handle = &static_cast<ReadFileAsyncHandle*>(ctx->nativeHandle)->base;
  } else {
    handle = static_cast<WrapperAsyncHandle*>(ctx->nativeHandle);
  }

  handle->canceled = 1;

  return env.Undefined();
}

// --------------------------------------------------------------------------
// setRefreshedToken(handle, options): void
// Called by the JS polling loop when C++ requests a token refresh.
// options: { jwt?, r2AccessKeyId?, r2SecretAccessKey?, r2SessionToken?, expirationMs }
// --------------------------------------------------------------------------
static Napi::Value NapiSetRefreshedToken(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 2 || !info[0].IsExternal() || !info[1].IsObject()) {
    Napi::TypeError::New(env, "Expected (handle, options) arguments")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  auto* ctx = info[0].As<Napi::External<HandleContext>>().Data();
  if (!ctx || !ctx->nativeHandle || ctx->freed || ctx->isReadFileHandle) {
    Napi::Error::New(env, "Handle is invalid or already freed")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  WrapperAsyncHandle* handle = static_cast<WrapperAsyncHandle*>(ctx->nativeHandle);
  Napi::Object opts = info[1].As<Napi::Object>();

  // Write JWT (SeaweedFS)
  {
    Napi::Value val = opts.Get("jwt");
    if (val.IsString()) {
      std::string jwt = val.As<Napi::String>().Utf8Value();
      strncpy(handle->refreshedJwt, jwt.c_str(), sizeof(handle->refreshedJwt) - 1);
      handle->refreshedJwt[sizeof(handle->refreshedJwt) - 1] = '\0';
    }
  }

  // Write S3 credentials (used by the S3 adapter; gateway uses only the JWT)
  {
    Napi::Value val = opts.Get("s3AccessKeyId");
    if (val.IsString()) {
      std::string s = val.As<Napi::String>().Utf8Value();
      strncpy(handle->refreshedS3AccessKeyId, s.c_str(), sizeof(handle->refreshedS3AccessKeyId) - 1);
      handle->refreshedS3AccessKeyId[sizeof(handle->refreshedS3AccessKeyId) - 1] = '\0';
    }
  }
  {
    Napi::Value val = opts.Get("s3SecretAccessKey");
    if (val.IsString()) {
      std::string s = val.As<Napi::String>().Utf8Value();
      strncpy(handle->refreshedS3SecretAccessKey, s.c_str(), sizeof(handle->refreshedS3SecretAccessKey) - 1);
      handle->refreshedS3SecretAccessKey[sizeof(handle->refreshedS3SecretAccessKey) - 1] = '\0';
    }
  }
  {
    Napi::Value val = opts.Get("s3SessionToken");
    if (val.IsString()) {
      std::string s = val.As<Napi::String>().Utf8Value();
      strncpy(handle->refreshedS3SessionToken, s.c_str(), sizeof(handle->refreshedS3SessionToken) - 1);
      handle->refreshedS3SessionToken[sizeof(handle->refreshedS3SessionToken) - 1] = '\0';
    }
  }

  // Write expiration
  {
    Napi::Value val = opts.Get("expirationMs");
    if (val.IsNumber()) {
      handle->refreshedExpirationMs = static_cast<uint64_t>(val.As<Napi::Number>().Int64Value());
    }
  }

  // Signal C++ that the refresh is complete
  handle->tokenRefreshCompleted = 1;

  return env.Undefined();
}

// --------------------------------------------------------------------------
// freeHandle(handle): void
// --------------------------------------------------------------------------
static Napi::Value NapiFreeHandle(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsExternal()) {
    Napi::TypeError::New(env, "Expected handle (External) argument")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  auto* ctx = info[0].As<Napi::External<HandleContext>>().Data();
  if (ctx) {
    ctx->Free();
  }

  return env.Undefined();
}

// --------------------------------------------------------------------------
// getReadFileData(handle): Buffer
// --------------------------------------------------------------------------
static Napi::Value NapiGetReadFileData(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsExternal()) {
    Napi::TypeError::New(env, "Expected handle (External) argument")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  auto* ctx = info[0].As<Napi::External<HandleContext>>().Data();
  if (!ctx || !ctx->nativeHandle || ctx->freed || !ctx->isReadFileHandle) {
    Napi::Error::New(env, "Handle is invalid, freed, or not a read-file handle")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  auto* rfHandle = static_cast<ReadFileAsyncHandle*>(ctx->nativeHandle);

  void* data = ::GetReadFileData(rfHandle);
  uint64_t size = ::GetReadFileSize(rfHandle);

  if (!data || size == 0) {
    return Napi::Buffer<uint8_t>::New(env, 0);
  }

  // Copy data into a new Node.js Buffer (wrapper frees the original on FreeReadFileHandle)
  return Napi::Buffer<uint8_t>::Copy(env, static_cast<uint8_t*>(data), static_cast<size_t>(size));
}

// --------------------------------------------------------------------------
// getReadFileSize(handle): number
// --------------------------------------------------------------------------
static Napi::Value NapiGetReadFileSize(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsExternal()) {
    Napi::TypeError::New(env, "Expected handle (External) argument")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  auto* ctx = info[0].As<Napi::External<HandleContext>>().Data();
  if (!ctx || !ctx->nativeHandle || ctx->freed || !ctx->isReadFileHandle) {
    return Napi::Number::New(env, 0);
  }

  auto* rfHandle = static_cast<ReadFileAsyncHandle*>(ctx->nativeHandle);
  uint64_t size = ::GetReadFileSize(rfHandle);

  return Napi::Number::New(env, static_cast<double>(size));
}

// --------------------------------------------------------------------------
// freeReadFileHandle(handle): void, an alias for freeHandle
// --------------------------------------------------------------------------
static Napi::Value NapiFreeReadFileHandle(const Napi::CallbackInfo& info) {
  return NapiFreeHandle(info);
}

// --------------------------------------------------------------------------
// Module initialization
// --------------------------------------------------------------------------
static Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("submitAsync", Napi::Function::New(env, NapiSubmitAsync));
  exports.Set("pullAsync", Napi::Function::New(env, NapiPullAsync));
  exports.Set("pullSelectionAsync", Napi::Function::New(env, NapiPullSelectionAsync));
  exports.Set("filterPaths", Napi::Function::New(env, NapiFilterPaths));
  exports.Set("indexCacheCreate", Napi::Function::New(env, NapiIndexCacheCreate));
  exports.Set("indexCacheAdd", Napi::Function::New(env, NapiIndexCacheAdd));
  exports.Set("indexCacheQuery", Napi::Function::New(env, NapiIndexCacheQuery));
  exports.Set("indexCacheSerialize", Napi::Function::New(env, NapiIndexCacheSerialize));
  exports.Set("indexCacheStats", Napi::Function::New(env, NapiIndexCacheStats));
  exports.Set("indexCacheQuarantine", Napi::Function::New(env, NapiIndexCacheQuarantine));
  exports.Set("checkBlockData", Napi::Function::New(env, NapiCheckBlockData));
  exports.Set("getExistingStoreIndex", Napi::Function::New(env, NapiGetExistingStoreIndex));
  exports.Set("versionIndexChunkHashes", Napi::Function::New(env, NapiVersionIndexChunkHashes));
  exports.Set("storeBlockMapAsync", Napi::Function::New(env, NapiStoreBlockMapAsync));
  exports.Set("readFileFromVersionAsync", Napi::Function::New(env, NapiReadFileFromVersionAsync));
  exports.Set("getHandleStatus", Napi::Function::New(env, NapiGetHandleStatus));
  exports.Set("getHandleResult", Napi::Function::New(env, NapiGetHandleResult));
  exports.Set("cancelHandle", Napi::Function::New(env, NapiCancelHandle));
  exports.Set("setRefreshedToken", Napi::Function::New(env, NapiSetRefreshedToken));
  exports.Set("freeHandle", Napi::Function::New(env, NapiFreeHandle));
  exports.Set("getReadFileData", Napi::Function::New(env, NapiGetReadFileData));
  exports.Set("getReadFileSize", Napi::Function::New(env, NapiGetReadFileSize));
  exports.Set("freeReadFileHandle", Napi::Function::New(env, NapiFreeReadFileHandle));

  return exports;
}

NODE_API_MODULE(longtail_addon, Init)
