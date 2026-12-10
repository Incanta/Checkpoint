#include "prefetch-block-store.h"

#include <errno.h>

#include <condition_variable>
#include <deque>
#include <mutex>
#include <new>
#include <thread>
#include <unordered_map>
#include <vector>

namespace {

enum class EntryState { Queued, InFlight, Ready, Failed, Taken };

struct Entry {
  EntryState state = EntryState::Queued;
  struct Longtail_StoredBlock* block = nullptr;
  uint64_t bytes = 0;
};

struct PrefetchBlockStore {
  struct Longtail_BlockStoreAPI m_API;
  struct Longtail_BlockStoreAPI* m_Inner;
  uint64_t m_Budget;
  uint32_t m_ThreadCount;

  std::mutex m_Mutex;
  // Read-ahead threads wait here for work or for room in the budget.
  std::condition_variable m_WorkCv;
  // Requests wait here for a download in progress.
  std::condition_variable m_ReadyCv;
  std::deque<uint64_t> m_Queue;
  std::unordered_map<uint64_t, Entry> m_Entries;
  uint64_t m_HeldBytes = 0;
  bool m_Stop = false;
  std::vector<std::thread> m_Threads;
  PrefetchBlockStoreStats m_Stats{};
};

// Waits for one block from the inner store, whether it answers on this
// thread or another.
struct SyncGet {
  struct Longtail_AsyncGetStoredBlockAPI m_API;
  std::mutex m_Mutex;
  std::condition_variable m_Cv;
  bool m_Done = false;
  int m_Err = 0;
  struct Longtail_StoredBlock* m_Block = nullptr;

  static void OnComplete(struct Longtail_AsyncGetStoredBlockAPI* api, struct Longtail_StoredBlock* block, int err) {
    SyncGet* self = (SyncGet*)api;
    std::lock_guard<std::mutex> lock(self->m_Mutex);
    self->m_Block = block;
    self->m_Err = err;
    self->m_Done = true;
    self->m_Cv.notify_all();
  }
};

int FetchBlock(struct Longtail_BlockStoreAPI* inner, uint64_t block_hash, struct Longtail_StoredBlock** out_block) {
  SyncGet get;
  Longtail_MakeAsyncGetStoredBlockAPI(&get.m_API, 0, SyncGet::OnComplete);
  int err = inner->GetStoredBlock(inner, block_hash, &get.m_API);
  if (err) return err;
  std::unique_lock<std::mutex> lock(get.m_Mutex);
  get.m_Cv.wait(lock, [&] { return get.m_Done; });
  *out_block = get.m_Block;
  return get.m_Err;
}

uint64_t BlockBytes(const struct Longtail_StoredBlock* block) {
  return block ? (uint64_t)block->m_BlockChunksDataSize : 0;
}

void ReadAheadThread(PrefetchBlockStore* store) {
  std::unique_lock<std::mutex> lock(store->m_Mutex);
  for (;;) {
    store->m_WorkCv.wait(lock, [&] {
      return store->m_Stop || (!store->m_Queue.empty() && store->m_HeldBytes < store->m_Budget);
    });
    if (store->m_Stop) return;

    const uint64_t block_hash = store->m_Queue.front();
    store->m_Queue.pop_front();
    auto it = store->m_Entries.find(block_hash);
    if (it == store->m_Entries.end() || it->second.state != EntryState::Queued) continue;
    // A later PreflightGet may rehash the map while the lock is released,
    // which moves no element, so a pointer to the entry stays valid where an
    // iterator would not.
    Entry* entry_ptr = &it->second;
    entry_ptr->state = EntryState::InFlight;

    lock.unlock();
    struct Longtail_StoredBlock* block = nullptr;
    int err = FetchBlock(store->m_Inner, block_hash, &block);
    lock.lock();

    Entry& entry = *entry_ptr;
    if (err || !block) {
      entry.state = EntryState::Failed;
    } else {
      entry.state = EntryState::Ready;
      entry.block = block;
      entry.bytes = BlockBytes(block);
      store->m_HeldBytes += entry.bytes;
      store->m_Stats.prefetched++;
      if (store->m_HeldBytes > store->m_Stats.peak_bytes) store->m_Stats.peak_bytes = store->m_HeldBytes;
    }
    store->m_ReadyCv.notify_all();
  }
}

void Dispose(struct Longtail_API* api) {
  PrefetchBlockStore* store = (PrefetchBlockStore*)api;
  {
    std::lock_guard<std::mutex> lock(store->m_Mutex);
    store->m_Stop = true;
  }
  store->m_WorkCv.notify_all();
  for (auto& thread : store->m_Threads) thread.join();
  for (auto& [hash, entry] : store->m_Entries) {
    if (entry.state == EntryState::Ready && entry.block) {
      entry.block->Dispose(entry.block);
    }
  }
  store->~PrefetchBlockStore();
  Longtail_Free(store);
}

int PutStoredBlock(struct Longtail_BlockStoreAPI* api, struct Longtail_StoredBlock* stored_block, struct Longtail_AsyncPutStoredBlockAPI* async_complete_api) {
  PrefetchBlockStore* store = (PrefetchBlockStore*)api;
  return store->m_Inner->PutStoredBlock(store->m_Inner, stored_block, async_complete_api);
}

int PreflightGet(struct Longtail_BlockStoreAPI* api, uint32_t block_count, const TLongtail_Hash* block_hashes, struct Longtail_AsyncPreflightStartedAPI* optional_async_complete_api) {
  PrefetchBlockStore* store = (PrefetchBlockStore*)api;
  {
    std::lock_guard<std::mutex> lock(store->m_Mutex);
    for (uint32_t i = 0; i < block_count; ++i) {
      if (store->m_Entries.emplace(block_hashes[i], Entry{}).second) {
        store->m_Queue.push_back(block_hashes[i]);
      }
    }
    const size_t wanted = store->m_Queue.size() < store->m_ThreadCount ? store->m_Queue.size() : store->m_ThreadCount;
    while (store->m_Threads.size() < wanted) {
      store->m_Threads.emplace_back(ReadAheadThread, store);
    }
  }
  store->m_WorkCv.notify_all();
  return store->m_Inner->PreflightGet(store->m_Inner, block_count, block_hashes, optional_async_complete_api);
}

int GetStoredBlock(struct Longtail_BlockStoreAPI* api, uint64_t block_hash, struct Longtail_AsyncGetStoredBlockAPI* async_complete_api) {
  PrefetchBlockStore* store = (PrefetchBlockStore*)api;
  struct Longtail_StoredBlock* ready = nullptr;
  {
    std::unique_lock<std::mutex> lock(store->m_Mutex);
    auto it = store->m_Entries.find(block_hash);
    if (it != store->m_Entries.end()) {
      Entry& entry = it->second;
      if (entry.state == EntryState::Queued) {
        // Not started: fetch it here, and the read-ahead skips it.
        entry.state = EntryState::Taken;
      } else if (entry.state == EntryState::InFlight) {
        store->m_Stats.waits++;
        store->m_ReadyCv.wait(lock, [&] { return entry.state != EntryState::InFlight; });
      }
      if (entry.state == EntryState::Ready) {
        ready = entry.block;
        entry.block = nullptr;
        entry.state = EntryState::Taken;
        store->m_HeldBytes -= entry.bytes;
        store->m_Stats.hits++;
      } else if (entry.state == EntryState::Failed) {
        // Asked again here; a transient failure gets a second chance.
        entry.state = EntryState::Taken;
      }
    }
    if (!ready) store->m_Stats.direct++;
  }
  if (ready) {
    store->m_WorkCv.notify_all();
    async_complete_api->OnComplete(async_complete_api, ready, 0);
    return 0;
  }
  return store->m_Inner->GetStoredBlock(store->m_Inner, block_hash, async_complete_api);
}

int GetExistingContent(struct Longtail_BlockStoreAPI* api, uint32_t chunk_count, const TLongtail_Hash* chunk_hashes, uint32_t min_block_usage_percent, struct Longtail_AsyncGetExistingContentAPI* async_complete_api) {
  PrefetchBlockStore* store = (PrefetchBlockStore*)api;
  return store->m_Inner->GetExistingContent(store->m_Inner, chunk_count, chunk_hashes, min_block_usage_percent, async_complete_api);
}

int PruneBlocks(struct Longtail_BlockStoreAPI* api, uint32_t block_keep_count, const TLongtail_Hash* block_keep_hashes, struct Longtail_AsyncPruneBlocksAPI* async_complete_api) {
  PrefetchBlockStore* store = (PrefetchBlockStore*)api;
  return store->m_Inner->PruneBlocks(store->m_Inner, block_keep_count, block_keep_hashes, async_complete_api);
}

int GetStats(struct Longtail_BlockStoreAPI* api, struct Longtail_BlockStore_Stats* out_stats) {
  PrefetchBlockStore* store = (PrefetchBlockStore*)api;
  return store->m_Inner->GetStats(store->m_Inner, out_stats);
}

int Flush(struct Longtail_BlockStoreAPI* api, struct Longtail_AsyncFlushAPI* async_complete_api) {
  PrefetchBlockStore* store = (PrefetchBlockStore*)api;
  return store->m_Inner->Flush(store->m_Inner, async_complete_api);
}

}  // namespace

struct Longtail_BlockStoreAPI* CreatePrefetchBlockStoreAPI(
    struct Longtail_BlockStoreAPI* inner,
    uint64_t budget_bytes,
    uint32_t thread_count) {
  void* mem = Longtail_Alloc("PrefetchBlockStore", sizeof(PrefetchBlockStore));
  if (!mem) return nullptr;
  PrefetchBlockStore* store = new (mem) PrefetchBlockStore();
  store->m_Inner = inner;
  store->m_Budget = budget_bytes;
  store->m_ThreadCount = thread_count > 0 ? thread_count : 1;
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

void PrefetchBlockStore_GetStats(struct Longtail_BlockStoreAPI* api, struct PrefetchBlockStoreStats* out_stats) {
  PrefetchBlockStore* store = (PrefetchBlockStore*)api;
  std::lock_guard<std::mutex> lock(store->m_Mutex);
  *out_stats = store->m_Stats;
  out_stats->unused = 0;
  for (const auto& [hash, entry] : store->m_Entries) {
    if (entry.state == EntryState::Ready) out_stats->unused++;
  }
}
