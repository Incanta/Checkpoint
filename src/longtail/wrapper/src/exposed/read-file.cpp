#include <lrublockstore/longtail_lrublockstore.h>
#include <shareblockstore/longtail_shareblockstore.h>

#include <unordered_map>
#include <vector>

#include "../util/existing-content.h"
#include "../util/version-index-io.h"
#include "../util/verifying-block-store.h"
#include "main.h"

// Structure to hold the result of reading a file
struct ReadFileResult {
  void* data;
  uint64_t size;
  int32_t error;
};

// Find asset index by path in version index
static int FindAssetIndexByPath(
    struct Longtail_HashAPI* hash_api,
    const struct Longtail_VersionIndex* version_index,
    const char* path,
    uint32_t* out_asset_index) {
  TLongtail_Hash path_hash;
  int err = Longtail_GetPathHash(hash_api, path, &path_hash);
  if (err) {
    return err;
  }

  uint32_t asset_count = *version_index->m_AssetCount;

  std::cerr << "Looking for path: '" << path << "' (hash: " << path_hash << ") in " << asset_count << " assets" << std::endl;

  for (uint32_t i = 0; i < asset_count; ++i) {
    const char* asset_path = &version_index->m_NameData[version_index->m_NameOffsets[i]];
    if (version_index->m_PathHashes[i] == path_hash) {
      // Verify by comparing actual path string
      if (strcmp(asset_path, path) == 0) {
        *out_asset_index = i;
        return 0;
      } else {
        std::cerr << "Hash matched but path differs: stored='" << asset_path << "'" << std::endl;
      }
    }
  }

  // Debug: print first few asset paths
  std::cerr << "First 10 asset paths in version:" << std::endl;
  for (uint32_t i = 0; i < asset_count && i < 10; ++i) {
    const char* asset_path = &version_index->m_NameData[version_index->m_NameOffsets[i]];
    std::cerr << "  [" << i << "]: '" << asset_path << "'" << std::endl;
  }

  return ENOENT;  // File not found
}

// Read a single file from a version and return its content in a buffer
static int ReadFileFromVersionSync(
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
    WrapperAsyncHandle* handle,
    void** out_data,
    uint64_t* out_size) {
  *out_data = nullptr;
  *out_size = 0;

  struct Longtail_HashRegistryAPI* hash_registry = Longtail_CreateFullHashRegistry();
  struct Longtail_JobAPI* job_api = Longtail_CreateBikeshedJobAPI(1, 0);
  struct Longtail_CompressionRegistryAPI* compression_registry = Longtail_CreateFullCompressionRegistry();

  struct Longtail_StorageAPI* remote_storage_api;
  if (StorageType && strcmp(StorageType, "gateway") == 0) {
    remote_storage_api = CreateGatewayStorageAPI(GatewayUrl, JWT);
  } else {
    remote_storage_api = CreateS3StorageAPI(S3Endpoint, S3Region, S3Bucket, S3AccessKeyId, S3SecretAccessKey, S3SessionToken);
  }

  struct Longtail_BlockStoreAPI* store_block_remotestore_api = Longtail_CreateFSBlockStoreAPI(
      job_api,
      remote_storage_api,
      RemoteBasePath,
      0,
      0);  // No mmap for remote

  struct Longtail_BlockStoreAPI* compress_block_store_api = Longtail_CreateCompressBlockStoreAPI(
      store_block_remotestore_api,
      compression_registry);

  // Checks each decompressed block against its hashes before its chunks are
  // copied out (see verifying-block-store.h).
  struct Longtail_BlockStoreAPI* verify_block_store_api = CreateVerifyingBlockStoreAPI(
      compress_block_store_api, hash_registry, handle, nullptr, nullptr);

  struct Longtail_BlockStoreAPI* lru_block_store_api = Longtail_CreateLRUBlockStoreAPI(verify_block_store_api, 32);
  struct Longtail_BlockStoreAPI* store_block_store_api = Longtail_CreateShareBlockStoreAPI(lru_block_store_api);

  // Read version index from remote
  std::stringstream version_index_stream;
  version_index_stream << std::string(RemoteBasePath) << std::string("/versions/") << VersionIndexName;
  std::string remote_version_index_path = version_index_stream.str();

  SetHandleStep(handle, "Reading version index");

  struct Longtail_VersionIndex* version_index = nullptr;
  int err = version_index_io::ReadVerified(remote_storage_api, remote_version_index_path.c_str(), std::string(VersionIndexName), &version_index);
  if (err) {
    // EBADMSG: the bytes in storage do not hash to the name the changelist
    // recorded, so this is not the index that was submitted.
    SetHandleStep(handle, err == EBADMSG ? "Version index failed verification: its content does not match its name" : "Failed to read version index");
    handle->error = err;
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(lru_block_store_api);
    SAFE_DISPOSE_API(verify_block_store_api);
    SAFE_DISPOSE_API(compress_block_store_api);
    SAFE_DISPOSE_API(store_block_remotestore_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  // Get the hash API for this version
  uint32_t hashing_type = *version_index->m_HashIdentifier;
  VerifyingBlockStore_SetHashIdentifier(verify_block_store_api, hashing_type);
  struct Longtail_HashAPI* hash_api;
  err = hash_registry->GetHashAPI(hash_registry, hashing_type, &hash_api);
  if (err) {
    SetHandleStep(handle, "Failed to get hash API");
    handle->error = err;
    Longtail_Free(version_index);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(lru_block_store_api);
    SAFE_DISPOSE_API(verify_block_store_api);
    SAFE_DISPOSE_API(compress_block_store_api);
    SAFE_DISPOSE_API(store_block_remotestore_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  // Normalize file path - Longtail stores paths with a leading slash
  // std::string normalized_path = FilePath;
  // if (normalized_path.empty() || normalized_path[0] != '/') {
  //   normalized_path = "/" + normalized_path;
  // }

  // Find the asset in the version index
  SetHandleStep(handle, "Finding file in version");
  uint32_t asset_index;
  err = FindAssetIndexByPath(hash_api, version_index, FilePath, &asset_index);
  if (err) {
    SetHandleStep(handle, "File not found in version");
    handle->error = err;
    Longtail_Free(version_index);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(lru_block_store_api);
    SAFE_DISPOSE_API(verify_block_store_api);
    SAFE_DISPOSE_API(compress_block_store_api);
    SAFE_DISPOSE_API(store_block_remotestore_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  // Get the file size
  uint64_t file_size = version_index->m_AssetSizes[asset_index];

  // Handle empty files
  if (file_size == 0) {
    *out_data = nullptr;
    *out_size = 0;
    SetHandleStep(handle, "Completed");
    handle->error = 0;
    Longtail_Free(version_index);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(lru_block_store_api);
    SAFE_DISPOSE_API(verify_block_store_api);
    SAFE_DISPOSE_API(compress_block_store_api);
    SAFE_DISPOSE_API(store_block_remotestore_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return 0;
  }

  // Get chunk information for this asset
  uint32_t chunk_index_start = version_index->m_AssetChunkIndexStarts[asset_index];
  uint32_t chunk_count = version_index->m_AssetChunkCounts[asset_index];

  // Collect chunk hashes for this file
  TLongtail_Hash* chunk_hashes = (TLongtail_Hash*)Longtail_Alloc(0, sizeof(TLongtail_Hash) * chunk_count);
  if (!chunk_hashes) {
    SetHandleStep(handle, "Memory allocation failed");
    handle->error = ENOMEM;
    Longtail_Free(version_index);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(lru_block_store_api);
    SAFE_DISPOSE_API(verify_block_store_api);
    SAFE_DISPOSE_API(compress_block_store_api);
    SAFE_DISPOSE_API(store_block_remotestore_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return ENOMEM;
  }

  for (uint32_t i = 0; i < chunk_count; ++i) {
    uint32_t chunk_index = version_index->m_AssetChunkIndexes[chunk_index_start + i];
    chunk_hashes[i] = version_index->m_ChunkHashes[chunk_index];
  }

  // Find the blocks holding these chunks. The version's block map
  // (versions/<name>.lsi) names them directly; a version submitted before
  // block maps falls back to the repo-wide store index, which is downloaded
  // whole.
  SetHandleStep(handle, "Fetching block information");
  struct Longtail_StoreIndex* store_index = 0;
  err = ENOENT;
  {
    std::string stem = VersionIndexName;
    if (stem.size() > 4 && stem.compare(stem.size() - 4, 4, ".lvi") == 0) {
      stem = stem.substr(0, stem.size() - 4);
    }
    const std::string map_path = std::string(RemoteBasePath) + "/versions/" + stem + ".lsi";
    struct Longtail_StoreIndex* block_map = 0;
    if (remote_storage_api->IsFile(remote_storage_api, map_path.c_str()) &&
        Longtail_ReadStoreIndex(remote_storage_api, map_path.c_str(), &block_map) == 0) {
      err = Longtail_GetExistingStoreIndex(block_map, chunk_count, chunk_hashes, 0, &store_index);
      Longtail_Free(block_map);
    }
  }
  if (err) {
    err = SyncGetExistingContent(store_block_store_api, chunk_count, chunk_hashes, 0, &store_index);
  }
  if (err) {
    SetHandleStep(handle, "Failed to get store index");
    handle->error = err;
    Longtail_Free(chunk_hashes);
    Longtail_Free(version_index);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(lru_block_store_api);
    SAFE_DISPOSE_API(verify_block_store_api);
    SAFE_DISPOSE_API(compress_block_store_api);
    SAFE_DISPOSE_API(store_block_remotestore_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return err;
  }

  // Build a lookup table for chunk hash -> store index position using std::unordered_map
  std::unordered_map<TLongtail_Hash, uint32_t> chunk_hash_to_index;
  chunk_hash_to_index.reserve(*store_index->m_ChunkCount);
  for (uint32_t i = 0; i < *store_index->m_ChunkCount; ++i) {
    chunk_hash_to_index[store_index->m_ChunkHashes[i]] = i;
  }

  // Which block each stored chunk is in, by its position in the index.
  std::vector<uint32_t> chunk_block(*store_index->m_ChunkCount, 0);
  for (uint32_t b = 0; b < *store_index->m_BlockCount; ++b) {
    const uint32_t first = store_index->m_BlockChunksOffsets[b];
    const uint32_t count = store_index->m_BlockChunkCounts[b];
    for (uint32_t c = 0; c < count; ++c) chunk_block[first + c] = b;
  }

  // Build block hash -> block index lookup using std::unordered_map
  std::unordered_map<TLongtail_Hash, uint32_t> block_hash_to_index;
  block_hash_to_index.reserve(*store_index->m_BlockCount);
  for (uint32_t i = 0; i < *store_index->m_BlockCount; ++i) {
    block_hash_to_index[store_index->m_BlockHashes[i]] = i;
  }

  // Allocate output buffer
  void* file_data = Longtail_Alloc(0, (size_t)file_size);
  if (!file_data) {
    SetHandleStep(handle, "Memory allocation failed");
    handle->error = ENOMEM;
    Longtail_Free(store_index);
    Longtail_Free(chunk_hashes);
    Longtail_Free(version_index);
    ;
    Longtail_Free(version_index);
    SAFE_DISPOSE_API(store_block_store_api);
    SAFE_DISPOSE_API(lru_block_store_api);
    SAFE_DISPOSE_API(verify_block_store_api);
    SAFE_DISPOSE_API(compress_block_store_api);
    SAFE_DISPOSE_API(store_block_remotestore_api);
    SAFE_DISPOSE_API(remote_storage_api);
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    SAFE_DISPOSE_API(job_api);
    return ENOMEM;
  }

  // Offset of each of the asset's chunks within the file.
  std::vector<uint64_t> chunk_dest_offsets(chunk_count, 0);
  for (uint32_t i = 1; i < chunk_count; ++i) {
    const uint32_t prev = version_index->m_AssetChunkIndexes[chunk_index_start + i - 1];
    chunk_dest_offsets[i] = chunk_dest_offsets[i - 1] + version_index->m_ChunkSizes[prev];
  }

  // Read chunks and assemble file
  SetHandleStep(handle, "Downloading file content");
  uint64_t file_offset = 0;

  // Group chunks by block for efficient reading
  std::map<TLongtail_Hash, std::vector<uint32_t>> block_to_chunks;
  for (uint32_t i = 0; i < chunk_count; ++i) {
    TLongtail_Hash chunk_hash = chunk_hashes[i];
    auto chunk_it = chunk_hash_to_index.find(chunk_hash);
    if (chunk_it == chunk_hash_to_index.end()) {
      SetHandleStep(handle, "Chunk not found in store");
      handle->error = ENOENT;
      Longtail_Free(file_data);
      Longtail_Free(store_index);
      Longtail_Free(chunk_hashes);
      Longtail_Free(version_index);
      SAFE_DISPOSE_API(store_block_store_api);
      SAFE_DISPOSE_API(lru_block_store_api);
      SAFE_DISPOSE_API(verify_block_store_api);
      SAFE_DISPOSE_API(compress_block_store_api);
      SAFE_DISPOSE_API(store_block_remotestore_api);
      SAFE_DISPOSE_API(remote_storage_api);
      SAFE_DISPOSE_API(compression_registry);
      SAFE_DISPOSE_API(hash_registry);
      SAFE_DISPOSE_API(job_api);
      return ENOENT;
    }

    // Find which block this chunk is in
    uint32_t store_chunk_index = chunk_it->second;
    TLongtail_Hash block_hash = store_index->m_BlockHashes[chunk_block[store_chunk_index]];

    block_to_chunks[block_hash].push_back(i);
  }

  // Async block get callback
  struct AsyncGetStoredBlockComplete {
    struct Longtail_AsyncGetStoredBlockAPI m_API;
    HLongtail_Sema m_NotifySema;
    int m_Err;
    struct Longtail_StoredBlock* m_StoredBlock;
  };

  auto BlockGetOnComplete = [](struct Longtail_AsyncGetStoredBlockAPI* async_api,
                               struct Longtail_StoredBlock* stored_block, int err) {
    AsyncGetStoredBlockComplete* cb = (AsyncGetStoredBlockComplete*)async_api;
    cb->m_Err = err;
    cb->m_StoredBlock = stored_block;
    Longtail_PostSema(cb->m_NotifySema, 1);
  };

  // Process each block
  for (auto& [block_hash, chunk_indices] : block_to_chunks) {
    if (IsHandleCanceled(handle)) {
      Longtail_Free(file_data);
      Longtail_Free(store_index);
      Longtail_Free(chunk_hashes);
      Longtail_Free(version_index);
      SAFE_DISPOSE_API(store_block_store_api);
      SAFE_DISPOSE_API(lru_block_store_api);
      SAFE_DISPOSE_API(verify_block_store_api);
      SAFE_DISPOSE_API(compress_block_store_api);
      SAFE_DISPOSE_API(store_block_remotestore_api);
      SAFE_DISPOSE_API(remote_storage_api);
      SAFE_DISPOSE_API(compression_registry);
      SAFE_DISPOSE_API(hash_registry);
      SAFE_DISPOSE_API(job_api);
      return ECANCELED;
    }

    // Get the block
    AsyncGetStoredBlockComplete block_complete;
    block_complete.m_Err = EINVAL;
    block_complete.m_API.m_API.Dispose = nullptr;
    block_complete.m_API.OnComplete = BlockGetOnComplete;
    block_complete.m_StoredBlock = nullptr;
    Longtail_CreateSema(Longtail_Alloc(0, Longtail_GetSemaSize()), 0, &block_complete.m_NotifySema);

    err = store_block_store_api->GetStoredBlock(store_block_store_api, block_hash, &block_complete.m_API);
    if (err) {
      Longtail_DeleteSema(block_complete.m_NotifySema);
      Longtail_Free(block_complete.m_NotifySema);
      SetHandleStep(handle, "Failed to fetch block");
      handle->error = err;
      Longtail_Free(file_data);
      Longtail_Free(store_index);
      Longtail_Free(chunk_hashes);
      Longtail_Free(version_index);
      SAFE_DISPOSE_API(store_block_store_api);
      SAFE_DISPOSE_API(lru_block_store_api);
      SAFE_DISPOSE_API(verify_block_store_api);
      SAFE_DISPOSE_API(compress_block_store_api);
      SAFE_DISPOSE_API(store_block_remotestore_api);
      SAFE_DISPOSE_API(remote_storage_api);
      SAFE_DISPOSE_API(compression_registry);
      SAFE_DISPOSE_API(hash_registry);
      SAFE_DISPOSE_API(job_api);
      return err;
    }

    Longtail_WaitSema(block_complete.m_NotifySema, LONGTAIL_TIMEOUT_INFINITE);
    Longtail_DeleteSema(block_complete.m_NotifySema);
    Longtail_Free(block_complete.m_NotifySema);

    if (block_complete.m_Err) {
      handle->error = block_complete.m_Err;
      SetHandleReadFailureStep(handle, "Failed to read block");
      Longtail_Free(file_data);
      Longtail_Free(store_index);
      Longtail_Free(chunk_hashes);
      Longtail_Free(version_index);
      SAFE_DISPOSE_API(store_block_store_api);
      SAFE_DISPOSE_API(lru_block_store_api);
      SAFE_DISPOSE_API(verify_block_store_api);
      SAFE_DISPOSE_API(compress_block_store_api);
      SAFE_DISPOSE_API(store_block_remotestore_api);
      SAFE_DISPOSE_API(remote_storage_api);
      SAFE_DISPOSE_API(compression_registry);
      SAFE_DISPOSE_API(hash_registry);
      SAFE_DISPOSE_API(job_api);
      return block_complete.m_Err;
    }

    struct Longtail_StoredBlock* stored_block = block_complete.m_StoredBlock;
    struct Longtail_BlockIndex* block_index = stored_block->m_BlockIndex;

    // Build chunk offset within block
    uint32_t block_chunk_count = *block_index->m_ChunkCount;
    std::map<TLongtail_Hash, std::pair<uint32_t, uint32_t>> chunk_offset_size;  // hash -> (offset, size)
    uint32_t current_offset = 0;
    for (uint32_t c = 0; c < block_chunk_count; ++c) {
      chunk_offset_size[block_index->m_ChunkHashes[c]] = {current_offset, block_index->m_ChunkSizes[c]};
      current_offset += block_index->m_ChunkSizes[c];
    }

    // Copy chunks to output buffer (in order!)
    for (uint32_t chunk_idx : chunk_indices) {
      TLongtail_Hash chunk_hash = chunk_hashes[chunk_idx];
      auto it = chunk_offset_size.find(chunk_hash);
      if (it == chunk_offset_size.end()) {
        stored_block->Dispose(stored_block);
        SetHandleStep(handle, "Chunk not found in block");
        handle->error = ENOENT;
          Longtail_Free(file_data);
        Longtail_Free(store_index);
        Longtail_Free(chunk_hashes);
        Longtail_Free(version_index);
        SAFE_DISPOSE_API(store_block_store_api);
        SAFE_DISPOSE_API(lru_block_store_api);
        SAFE_DISPOSE_API(verify_block_store_api);
        SAFE_DISPOSE_API(compress_block_store_api);
        SAFE_DISPOSE_API(store_block_remotestore_api);
        SAFE_DISPOSE_API(remote_storage_api);
        SAFE_DISPOSE_API(compression_registry);
        SAFE_DISPOSE_API(hash_registry);
        SAFE_DISPOSE_API(job_api);
        return ENOENT;
      }

      uint32_t chunk_offset = it->second.first;
      uint32_t chunk_size = it->second.second;

      // Where this chunk goes in the file: the sizes of the asset's chunks
      // before it, summed once up front.
      const uint64_t dest_offset = chunk_dest_offsets[chunk_idx];

      memcpy((char*)file_data + dest_offset,
             (char*)stored_block->m_BlockData + chunk_offset,
             chunk_size);
    }

    stored_block->Dispose(stored_block);
  }

  // Success
  *out_data = file_data;
  *out_size = file_size;

  SetHandleStep(handle, "Completed");
  handle->error = 0;

  Longtail_Free(store_index);
  Longtail_Free(chunk_hashes);
  Longtail_Free(version_index);
  SAFE_DISPOSE_API(store_block_store_api);
  SAFE_DISPOSE_API(lru_block_store_api);
  SAFE_DISPOSE_API(verify_block_store_api);
  SAFE_DISPOSE_API(compress_block_store_api);
  SAFE_DISPOSE_API(store_block_remotestore_api);
  SAFE_DISPOSE_API(remote_storage_api);
  SAFE_DISPOSE_API(compression_registry);
  SAFE_DISPOSE_API(hash_registry);
  SAFE_DISPOSE_API(job_api);

  return 0;
}

// ReadFileAsyncHandle is defined in main.h

DLL_EXPORT ReadFileAsyncHandle* ReadFileFromVersionAsync(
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
    int LogLevel) {
  SetLogging(LogLevel);

  ReadFileAsyncHandle* handle = (ReadFileAsyncHandle*)Longtail_Alloc(0, sizeof(ReadFileAsyncHandle));
  if (!handle) {
    return nullptr;
  }

  memset(handle, 0, sizeof(ReadFileAsyncHandle));
  SetHandleStep(&handle->base, "Initializing");

  std::thread read_thread([=]() {
    void* data = nullptr;
    uint64_t size = 0;

    int32_t err = ReadFileFromVersionSync(
        FilePath,
        VersionIndexName,
        RemoteBasePath,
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
        &handle->base,
        &data,
        &size);

    if (err) {
      std::cerr << "Failed to read file from version, " << err << ": " << handle->base.currentStep << std::endl;
      // The cancel paths return without recording the error.
      if (handle->base.error == 0) {
        handle->base.error = err;
      }
    }

    handle->data = data;
    handle->size = size;

    // `completed` is the poller's cue to read data/size and then free the
    // handle, so it has to be the last thing this thread does to it.
    // ReadFileFromVersionSync used to set it itself, before returning, which
    // left a window (the whole API teardown) where a poll saw a finished read
    // with data == nullptr and size == 0 and reported a real file as empty.
    handle->base.completed = 1;
  });

  read_thread.detach();

  return handle;
}

DLL_EXPORT void FreeReadFileHandle(ReadFileAsyncHandle* handle) {
  if (handle) {
    if (handle->data) {
      Longtail_Free(handle->data);
    }
    Longtail_Free(handle);
  }
}

DLL_EXPORT void* GetReadFileData(ReadFileAsyncHandle* handle) {
  return handle ? handle->data : nullptr;
}

DLL_EXPORT uint64_t GetReadFileSize(ReadFileAsyncHandle* handle) {
  return handle ? handle->size : 0;
}
