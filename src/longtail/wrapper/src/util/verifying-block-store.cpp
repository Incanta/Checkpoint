#include "verifying-block-store.h"

#include <errno.h>
#include <string.h>

#include <atomic>
#include <cstdio>
#include <mutex>
#include <new>
#include <string>
#include <unordered_set>
#include <vector>

#include "flush.h"
#include "verify-blocks.h"

void SetHandleStep(WrapperAsyncHandle* handle, const char* step);

namespace verifying_block_store {

// Matches LONGTAIL_COMPRESSBLOCKSTORE_MAX_BLOCK_DATA_SIZE in Longtail's
// compress block store, which refuses larger blocks the same way.
static const uint32_t kMaxBlockDataSize = 512u * 1024u * 1024u;

std::string BlockHashText(TLongtail_Hash block_hash) {
  char text[19];
  snprintf(text, sizeof(text), "0x%016llx", (unsigned long long)block_hash);
  return std::string(text);
}

std::string CheckStoredBlock(
    struct Longtail_HashRegistryAPI* hash_registry,
    uint32_t expected_hash_identifier,
    TLongtail_Hash expected_block_hash,
    const struct Longtail_StoredBlock* stored_block) {
  const struct Longtail_BlockIndex* block_index = stored_block ? stored_block->m_BlockIndex : nullptr;
  if (!block_index || !block_index->m_BlockHash || !block_index->m_ChunkCount) {
    return "it has no block header";
  }
  if (*block_index->m_BlockHash != expected_block_hash) {
    return "its header names block " + BlockHashText(*block_index->m_BlockHash);
  }
  const uint32_t chunk_count = *block_index->m_ChunkCount;
  if (chunk_count == 0) {
    return "its header lists no chunks";
  }

  if (expected_hash_identifier != 0 && *block_index->m_HashIdentifier != expected_hash_identifier) {
    return "its header names a different hash type than the repo uses";
  }
  struct Longtail_HashAPI* hash_api = nullptr;
  if (hash_registry->GetHashAPI(hash_registry, *block_index->m_HashIdentifier, &hash_api) != 0 || !hash_api) {
    return "its header names an unknown hash type";
  }

  // A block's name is the hash of its chunk hash list (see
  // Longtail_CreateBlockIndex), so a header that lists other chunks than the
  // ones its block was named for cannot keep the name.
  TLongtail_Hash list_hash = 0;
  if (hash_api->HashBuffer(hash_api, (uint32_t)(sizeof(TLongtail_Hash) * chunk_count),
                           block_index->m_ChunkHashes, &list_hash) != 0) {
    return "its chunk list could not be hashed";
  }
  if (list_hash != expected_block_hash) {
    return "its chunk list does not hash to its name";
  }

  uint64_t total = 0;
  for (uint32_t i = 0; i < chunk_count; ++i) {
    total += block_index->m_ChunkSizes[i];
  }
  if (total != stored_block->m_BlockChunksDataSize) {
    return "its chunk sizes do not add up to its data";
  }

  const uint8_t* data = (const uint8_t*)stored_block->m_BlockData;
  uint64_t offset = 0;
  for (uint32_t i = 0; i < chunk_count; ++i) {
    const uint32_t size = block_index->m_ChunkSizes[i];
    TLongtail_Hash chunk_hash = 0;
    if (hash_api->HashBuffer(hash_api, size, data + offset, &chunk_hash) != 0) {
      return "a chunk could not be hashed";
    }
    if (chunk_hash != block_index->m_ChunkHashes[i]) {
      return "chunk " + std::to_string(i) + " does not match its hash";
    }
    offset += size;
  }
  return std::string();
}

std::string CheckBlockData(
    struct Longtail_HashRegistryAPI* hash_registry,
    struct Longtail_CompressionRegistryAPI* compression_registry,
    uint32_t expected_hash_identifier,
    TLongtail_Hash expected_block_hash,
    const void* data,
    size_t size) {
  struct Longtail_StoredBlock* raw = nullptr;
  if (size == 0 || Longtail_ReadStoredBlockFromBuffer(data, size, &raw) != 0 || !raw) {
    return "it is not a readable block";
  }

  std::string problem;
  const uint32_t tag = *raw->m_BlockIndex->m_Tag;
  if (tag == 0) {
    problem = CheckStoredBlock(hash_registry, expected_hash_identifier, expected_block_hash, raw);
  } else {
    // The same layout and bounds Longtail's compress block store reads: two
    // sizes, then the compressed chunk data.
    struct Longtail_CompressionAPI* compression_api = nullptr;
    uint32_t settings = 0;
    if (compression_registry->GetCompressionAPI(compression_registry, tag, &compression_api, &settings) != 0) {
      problem = "its compression type is unknown";
    } else if (raw->m_BlockChunksDataSize < sizeof(uint32_t) * 2) {
      problem = "it is not a readable block";
    } else {
      const uint32_t* header = (const uint32_t*)raw->m_BlockData;
      const uint32_t uncompressed_size = header[0];
      const uint32_t compressed_size = header[1];
      if (compressed_size > raw->m_BlockChunksDataSize - sizeof(uint32_t) * 2 ||
          uncompressed_size > kMaxBlockDataSize) {
        problem = "its compressed sizes are out of range";
      } else {
        std::vector<char> uncompressed(uncompressed_size ? uncompressed_size : 1);
        size_t real_size = 0;
        int err = compression_api->Decompress(compression_api, (const char*)&header[2], uncompressed.data(),
                                              compressed_size, uncompressed_size, &real_size);
        if (err || real_size != uncompressed_size) {
          problem = "it does not decompress";
        } else {
          struct Longtail_StoredBlock view;
          memset(&view, 0, sizeof(view));
          view.m_BlockIndex = raw->m_BlockIndex;
          view.m_BlockData = uncompressed.data();
          view.m_BlockChunksDataSize = uncompressed_size;
          problem = CheckStoredBlock(hash_registry, expected_hash_identifier, expected_block_hash, &view);
        }
      }
    }
  }
  raw->Dispose(raw);
  return problem;
}

}  // namespace verifying_block_store

namespace {

struct VerifyingBlockStore {
  struct Longtail_BlockStoreAPI m_API;
  struct Longtail_BlockStoreAPI* m_Inner;
  struct Longtail_HashRegistryAPI* m_HashRegistry;
  std::atomic<uint32_t> m_HashIdentifier{0};
  WrapperAsyncHandle* m_Handle;
  struct Longtail_StorageAPI* m_CacheStorage;
  std::string m_CachePath;
  std::mutex m_Mutex;
  // Every block found damaged, to delete from the local cache once its
  // writes have landed (see Dispose).
  std::unordered_set<TLongtail_Hash> m_Damaged;
};

void EvictFromCache(VerifyingBlockStore* store, TLongtail_Hash block_hash) {
  if (!store->m_CacheStorage || store->m_CachePath.empty()) return;
  const std::string path = verify_blocks::BlockPath(store->m_CachePath, block_hash);
  if (store->m_CacheStorage->IsFile(store->m_CacheStorage, path.c_str())) {
    store->m_CacheStorage->RemoveFile(store->m_CacheStorage, path.c_str());
  }
}

void RecordDamage(VerifyingBlockStore* store, TLongtail_Hash block_hash, const std::string& problem) {
  const std::string name = verifying_block_store::BlockHashText(block_hash);
  LONGTAIL_LOG(0, LONGTAIL_LOG_LEVEL_ERROR, "Damaged block %s: %s", name.c_str(), problem.c_str())

  std::lock_guard<std::mutex> lock(store->m_Mutex);
  if (store->m_Handle && store->m_Handle->damagedBlock[0] == '\0') {
    snprintf(store->m_Handle->damagedBlock, sizeof(store->m_Handle->damagedBlock), "%s", name.c_str());
    snprintf(store->m_Handle->damageReason, sizeof(store->m_Handle->damageReason), "%s", problem.c_str());
  }
  // The local cache holds the block as it came from storage; keeping it would
  // fail every later pull without asking storage again. The cache may still
  // be writing it, so it is deleted again on Dispose.
  store->m_Damaged.insert(block_hash);
  EvictFromCache(store, block_hash);
}

struct VerifyGet {
  struct Longtail_AsyncGetStoredBlockAPI m_API;
  VerifyingBlockStore* m_Store;
  TLongtail_Hash m_BlockHash;
  struct Longtail_AsyncGetStoredBlockAPI* m_Outer;
};

void VerifyGet_OnComplete(struct Longtail_AsyncGetStoredBlockAPI* api, struct Longtail_StoredBlock* stored_block, int err) {
  VerifyGet* get = (VerifyGet*)api;
  VerifyingBlockStore* store = get->m_Store;
  const TLongtail_Hash block_hash = get->m_BlockHash;
  struct Longtail_AsyncGetStoredBlockAPI* outer = get->m_Outer;
  Longtail_Free(get);

  if (err == EBADF) {
    // Longtail's answer for a block it cannot parse or decompress: the bytes
    // in storage are not a block at all.
    RecordDamage(store, block_hash, "it is not a readable block");
    err = EBADMSG;
  } else if (err == 0 && stored_block) {
    const std::string problem = verifying_block_store::CheckStoredBlock(
        store->m_HashRegistry, store->m_HashIdentifier.load(), block_hash, stored_block);
    if (!problem.empty()) {
      RecordDamage(store, block_hash, problem);
      if (stored_block->Dispose) stored_block->Dispose(stored_block);
      stored_block = nullptr;
      err = EBADMSG;
    }
  }
  outer->OnComplete(outer, stored_block, err);
}

void Dispose(struct Longtail_API* api) {
  VerifyingBlockStore* store = (VerifyingBlockStore*)api;
  // The cache below writes a block it fetched after handing it up, so a
  // damaged one can land in the cache after it was deleted. Wait for those
  // writes, then delete again. The stores below are still alive: they are
  // disposed after this one.
  if (!store->m_Damaged.empty() && store->m_CacheStorage && !store->m_CachePath.empty()) {
    struct SyncFlush flush;
    if (SyncFlush_Init(&flush) == 0) {
      if (store->m_Inner->Flush(store->m_Inner, &flush.m_API) == 0) {
        SyncFlush_Wait(&flush);
      }
      SyncFlush_Dispose(&flush.m_API.m_API);
    }
    for (TLongtail_Hash block_hash : store->m_Damaged) {
      EvictFromCache(store, block_hash);
    }
  }
  store->~VerifyingBlockStore();
  Longtail_Free(store);
}

int PutStoredBlock(struct Longtail_BlockStoreAPI* api, struct Longtail_StoredBlock* stored_block, struct Longtail_AsyncPutStoredBlockAPI* async_complete_api) {
  VerifyingBlockStore* store = (VerifyingBlockStore*)api;
  return store->m_Inner->PutStoredBlock(store->m_Inner, stored_block, async_complete_api);
}

int PreflightGet(struct Longtail_BlockStoreAPI* api, uint32_t block_count, const TLongtail_Hash* block_hashes, struct Longtail_AsyncPreflightStartedAPI* optional_async_complete_api) {
  VerifyingBlockStore* store = (VerifyingBlockStore*)api;
  return store->m_Inner->PreflightGet(store->m_Inner, block_count, block_hashes, optional_async_complete_api);
}

int GetStoredBlock(struct Longtail_BlockStoreAPI* api, uint64_t block_hash, struct Longtail_AsyncGetStoredBlockAPI* async_complete_api) {
  VerifyingBlockStore* store = (VerifyingBlockStore*)api;
  void* mem = Longtail_Alloc("VerifyGet", sizeof(VerifyGet));
  if (!mem) return ENOMEM;
  VerifyGet* get = (VerifyGet*)mem;
  Longtail_MakeAsyncGetStoredBlockAPI(&get->m_API, 0, VerifyGet_OnComplete);
  get->m_Store = store;
  get->m_BlockHash = block_hash;
  get->m_Outer = async_complete_api;
  int err = store->m_Inner->GetStoredBlock(store->m_Inner, block_hash, &get->m_API);
  if (err) {
    // The inner store did not take the request, so OnComplete will not run.
    Longtail_Free(get);
    if (err == EBADF) {
      // Refused before it was ever handed back (a file too short to hold a
      // block header, for one): the same unreadable block as below.
      RecordDamage(store, block_hash, "it is not a readable block");
      return EBADMSG;
    }
  }
  return err;
}

int GetExistingContent(struct Longtail_BlockStoreAPI* api, uint32_t chunk_count, const TLongtail_Hash* chunk_hashes, uint32_t min_block_usage_percent, struct Longtail_AsyncGetExistingContentAPI* async_complete_api) {
  VerifyingBlockStore* store = (VerifyingBlockStore*)api;
  return store->m_Inner->GetExistingContent(store->m_Inner, chunk_count, chunk_hashes, min_block_usage_percent, async_complete_api);
}

int PruneBlocks(struct Longtail_BlockStoreAPI* api, uint32_t block_keep_count, const TLongtail_Hash* block_keep_hashes, struct Longtail_AsyncPruneBlocksAPI* async_complete_api) {
  VerifyingBlockStore* store = (VerifyingBlockStore*)api;
  return store->m_Inner->PruneBlocks(store->m_Inner, block_keep_count, block_keep_hashes, async_complete_api);
}

int GetStats(struct Longtail_BlockStoreAPI* api, struct Longtail_BlockStore_Stats* out_stats) {
  VerifyingBlockStore* store = (VerifyingBlockStore*)api;
  return store->m_Inner->GetStats(store->m_Inner, out_stats);
}

int Flush(struct Longtail_BlockStoreAPI* api, struct Longtail_AsyncFlushAPI* async_complete_api) {
  VerifyingBlockStore* store = (VerifyingBlockStore*)api;
  return store->m_Inner->Flush(store->m_Inner, async_complete_api);
}

}  // namespace

struct Longtail_BlockStoreAPI* CreateVerifyingBlockStoreAPI(
    struct Longtail_BlockStoreAPI* inner,
    struct Longtail_HashRegistryAPI* hash_registry,
    WrapperAsyncHandle* handle,
    struct Longtail_StorageAPI* optional_cache_storage,
    const char* optional_cache_path) {
  void* mem = Longtail_Alloc("VerifyingBlockStore", sizeof(VerifyingBlockStore));
  if (!mem) return nullptr;
  VerifyingBlockStore* store = new (mem) VerifyingBlockStore();
  store->m_Inner = inner;
  store->m_HashRegistry = hash_registry;
  store->m_Handle = handle;
  store->m_CacheStorage = optional_cache_storage;
  if (optional_cache_path) store->m_CachePath = optional_cache_path;
  return Longtail_MakeBlockStoreAPI(
      &store->m_API,
      Dispose,
      PutStoredBlock,
      PreflightGet,
      GetStoredBlock,
      GetExistingContent,
      PruneBlocks,
      GetStats,
      Flush);
}

void VerifyingBlockStore_SetHashIdentifier(struct Longtail_BlockStoreAPI* api, uint32_t hash_identifier) {
  ((VerifyingBlockStore*)api)->m_HashIdentifier.store(hash_identifier);
}

void SetHandleReadFailureStep(WrapperAsyncHandle* handle, const char* step) {
  if (handle->damagedBlock[0] == '\0') {
    SetHandleStep(handle, step);
    return;
  }
  std::string message = std::string("Damaged block ") + handle->damagedBlock +
                        " in storage: " + handle->damageReason;
  SetHandleStep(handle, message.c_str());
  handle->error = EBADMSG;
}
