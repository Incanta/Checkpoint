#include "prefetch-block-store.h"

#include <errno.h>

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <limits>
#include <map>
#include <mutex>
#include <new>
#include <thread>
#include <unordered_map>
#include <vector>

namespace {

constexpr uint32_t kNoPosition = std::numeric_limits<uint32_t>::max();
constexpr uint64_t kNever = std::numeric_limits<uint64_t>::max();
// How far past the start of a run, in plan positions, the read-ahead looks.
constexpr uint32_t kMaxDepth = 4096;

// A block that this store and the requests it was handed to share. The last
// holder to let go disposes it.
struct SharedBlock {
  std::atomic<uint32_t> refs{1};
  struct Longtail_StoredBlock* block = nullptr;
};

SharedBlock* NewShared(struct Longtail_StoredBlock* block) {
  void* mem = Longtail_Alloc("PrefetchBlockStore", sizeof(SharedBlock));
  if (!mem) return nullptr;
  SharedBlock* shared = new (mem) SharedBlock();
  shared->block = block;
  return shared;
}

void ReleaseShared(SharedBlock* shared) {
  if (shared->refs.fetch_sub(1, std::memory_order_acq_rel) != 1) return;
  if (shared->block && shared->block->Dispose) shared->block->Dispose(shared->block);
  shared->~SharedBlock();
  Longtail_Free(shared);
}

// What a request gets for a shared block: the block's fields, with a Dispose
// that lets go of this request's share.
struct BlockRef {
  struct Longtail_StoredBlock m_Block;
  SharedBlock* m_Shared;
};

int DisposeBlockRef(struct Longtail_StoredBlock* block) {
  BlockRef* ref = (BlockRef*)block;
  ReleaseShared(ref->m_Shared);
  Longtail_Free(ref);
  return 0;
}

struct Longtail_StoredBlock* NewRef(SharedBlock* shared) {
  void* mem = Longtail_Alloc("PrefetchBlockStore", sizeof(BlockRef));
  if (!mem) return nullptr;
  BlockRef* ref = (BlockRef*)mem;
  ref->m_Block.Dispose = DisposeBlockRef;
  ref->m_Block.m_BlockIndex = shared->block->m_BlockIndex;
  ref->m_Block.m_BlockData = shared->block->m_BlockData;
  ref->m_Block.m_BlockChunksDataSize = shared->block->m_BlockChunksDataSize;
  ref->m_Shared = shared;
  shared->refs.fetch_add(1, std::memory_order_relaxed);
  return &ref->m_Block;
}

enum class State { Idle, InFlight, Held };

struct Entry {
  State state = State::Idle;
  SharedBlock* shared = nullptr;
  uint64_t bytes = 0;
  // The read-ahead's download failed; requests fetch it themselves.
  bool failed = false;
  // Downloaded by the read-ahead and not asked for since.
  bool untaken = false;
  uint32_t downloads = 0;
  // Requests waiting for its download in progress.
  uint32_t waiters = 0;
  // Plan positions of the reads not yet served, ascending.
  std::vector<uint32_t> reads;
};

// The start of a run of unserved plan positions. Reads are served in plan
// order within a run, so each run is one stream of requests: the jobs after
// the last one taken, or the rest of a file being written as a chain.
struct Run {
  // Positions from the start up to here are downloaded, held, or need nothing.
  uint32_t ahead;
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
  std::vector<uint64_t> m_Plan;
  std::vector<uint8_t> m_Served;
  std::map<uint32_t, Run> m_Runs;
  std::unordered_map<uint64_t, Entry> m_Entries;
  std::vector<uint64_t> m_Held;
  uint64_t m_HeldBytes = 0;
  uint32_t m_InFlight = 0;
  uint64_t m_DownloadedBytes = 0;
  uint64_t m_DownloadedCount = 0;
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

// Everything below runs with m_Mutex held.

// The run that holds an unserved position.
std::map<uint32_t, Run>::iterator RunOf(PrefetchBlockStore* s, uint32_t pos) {
  auto it = s->m_Runs.upper_bound(pos);
  return it == s->m_Runs.begin() ? s->m_Runs.end() : std::prev(it);
}

void Serve(PrefetchBlockStore* s, uint32_t pos) {
  auto run = RunOf(s, pos);
  uint32_t ahead = pos + 1;
  if (run != s->m_Runs.end()) {
    ahead = std::max(ahead, run->second.ahead);
    if (run->first == pos) {
      s->m_Runs.erase(run);
    } else {
      // Split: the earlier part ends here, and the later part keeps what was
      // already looked at past this position.
      run->second.ahead = std::min(run->second.ahead, pos);
    }
  }
  s->m_Served[pos] = 1;
  // The position after it starts a run of its own, whether it was the start
  // of a run that moves on or the middle of one that splits.
  if (pos + 1 < s->m_Plan.size() && !s->m_Served[pos + 1]) {
    s->m_Runs.insert_or_assign(pos + 1, Run{ahead});
  }
  s->m_Stats.peak_streams = std::max<uint64_t>(s->m_Stats.peak_streams, s->m_Runs.size());
}

// Plan positions between the start of its run and the entry's nearest read;
// 0 while a request waits for it, kNever when it has no read left.
uint64_t Distance(PrefetchBlockStore* s, const Entry& e) {
  if (e.waiters > 0) return 0;
  uint64_t best = kNever;
  for (uint32_t r : e.reads) {
    auto run = RunOf(s, r);
    if (run != s->m_Runs.end()) best = std::min<uint64_t>(best, r - run->first);
  }
  return best;
}

// Serves one of the entry's planned reads: one that starts a run, which is
// the next read of a stream, or else the one nearest the start of its run.
void TakeRead(PrefetchBlockStore* s, Entry& e) {
  if (e.reads.empty()) return;
  size_t best_i = 0;
  uint64_t best_d = kNever;
  for (size_t i = 0; i < e.reads.size(); ++i) {
    auto run = RunOf(s, e.reads[i]);
    const uint64_t d = run == s->m_Runs.end() ? kNever - 1 : e.reads[i] - run->first;
    if (d < best_d) {
      best_d = d;
      best_i = i;
    }
  }
  const uint32_t pos = e.reads[best_i];
  e.reads.erase(e.reads.begin() + (ptrdiff_t)best_i);
  Serve(s, pos);
}

void Hold(PrefetchBlockStore* s, Entry& e, uint64_t hash, SharedBlock* shared) {
  e.shared = shared;
  e.bytes = BlockBytes(shared->block);
  e.state = State::Held;
  s->m_HeldBytes += e.bytes;
  s->m_Held.push_back(hash);
  s->m_Stats.peak_bytes = std::max(s->m_Stats.peak_bytes, s->m_HeldBytes);
}

// Stops holding the entry's block and returns the store's share of it.
SharedBlock* Unhold(PrefetchBlockStore* s, Entry& e, uint64_t hash) {
  SharedBlock* shared = e.shared;
  e.shared = nullptr;
  e.state = State::Idle;
  e.untaken = false;
  s->m_HeldBytes -= e.bytes;
  auto it = std::find(s->m_Held.begin(), s->m_Held.end(), hash);
  if (it != s->m_Held.end()) {
    *it = s->m_Held.back();
    s->m_Held.pop_back();
  }
  return shared;
}

void Evict(PrefetchBlockStore* s, Entry& e, uint64_t hash) {
  if (e.untaken) s->m_Stats.unused++;
  if (!e.reads.empty()) s->m_Stats.evicted++;
  ReleaseShared(Unhold(s, e, hash));
  // A run that had looked past one of its reads needs it downloaded again.
  for (uint32_t r : e.reads) {
    auto run = RunOf(s, r);
    if (run != s->m_Runs.end() && run->second.ahead > r) run->second.ahead = r;
  }
}

// The held block whose next read is furthest from the start of its run.
bool FurthestHeld(PrefetchBlockStore* s, uint64_t* out_hash, uint64_t* out_distance) {
  bool found = false;
  for (uint64_t hash : s->m_Held) {
    const uint64_t d = Distance(s, s->m_Entries.find(hash)->second);
    if (!found || d > *out_distance) {
      *out_hash = hash;
      *out_distance = d;
      found = true;
    }
  }
  return found;
}

// Makes room for `bytes` more by freeing held blocks needed later than
// `distance`; true when they fit.
bool MakeRoom(PrefetchBlockStore* s, uint64_t bytes, uint64_t distance) {
  while (s->m_HeldBytes + bytes > s->m_Budget) {
    uint64_t hash = 0;
    uint64_t furthest = 0;
    if (!FurthestHeld(s, &hash, &furthest) || furthest <= distance) return false;
    Evict(s, s->m_Entries.find(hash)->second, hash);
  }
  return true;
}

bool NeedsDownload(PrefetchBlockStore* s, uint32_t pos) {
  Entry& e = s->m_Entries.find(s->m_Plan[pos])->second;
  if (e.state != State::Idle || e.failed) return false;
  return std::binary_search(e.reads.begin(), e.reads.end(), pos);
}

// The next download: the first block not yet held in the run that has the
// least downloaded ahead of its start, so every stream gets blocks in turn.
bool PickDownload(PrefetchBlockStore* s, uint64_t* out_hash, Entry** out_entry) {
  const uint32_t plan_size = (uint32_t)s->m_Plan.size();
  for (;;) {
    std::map<uint32_t, Run>::iterator pick = s->m_Runs.end();
    for (auto it = s->m_Runs.begin(); it != s->m_Runs.end(); ++it) {
      const uint32_t start = it->first;
      uint32_t& ahead = it->second.ahead;
      ahead = std::max(ahead, start);
      while (ahead < plan_size && !s->m_Served[ahead] && ahead - start < kMaxDepth && !NeedsDownload(s, ahead)) {
        ahead++;
      }
      if (ahead >= plan_size || s->m_Served[ahead] || ahead - start >= kMaxDepth) continue;
      if (pick == s->m_Runs.end() || ahead - start < pick->second.ahead - pick->first) pick = it;
    }
    if (pick == s->m_Runs.end()) return false;

    const uint64_t depth = pick->second.ahead - pick->first;
    const uint64_t average = s->m_DownloadedCount ? s->m_DownloadedBytes / s->m_DownloadedCount : 0;
    if (s->m_HeldBytes + average * s->m_InFlight >= s->m_Budget) {
      // Room only by dropping a block needed later than this one.
      uint64_t victim = 0;
      uint64_t victim_distance = 0;
      if (!FurthestHeld(s, &victim, &victim_distance) || victim_distance <= depth) return false;
      Evict(s, s->m_Entries.find(victim)->second, victim);
      continue;
    }

    const uint64_t hash = s->m_Plan[pick->second.ahead];
    pick->second.ahead++;
    *out_hash = hash;
    *out_entry = &s->m_Entries.find(hash)->second;
    return true;
  }
}

// Hands a held block to a request, and lets it go after its last planned read
// once no other request waits for it.
struct Longtail_StoredBlock* HandOut(PrefetchBlockStore* s, Entry& e, uint64_t hash) {
  if (!e.reads.empty() || e.waiters > 0) return NewRef(e.shared);
  SharedBlock* shared = Unhold(s, e, hash);
  if (shared->refs.load(std::memory_order_acquire) == 1) {
    struct Longtail_StoredBlock* block = shared->block;
    shared->block = nullptr;
    ReleaseShared(shared);
    return block;
  }
  struct Longtail_StoredBlock* ref = NewRef(shared);
  ReleaseShared(shared);
  return ref;
}

void ReadAheadThread(PrefetchBlockStore* s) {
  std::unique_lock<std::mutex> lock(s->m_Mutex);
  for (;;) {
    if (s->m_Stop) return;
    uint64_t hash = 0;
    Entry* entry = nullptr;
    if (!PickDownload(s, &hash, &entry)) {
      s->m_WorkCv.wait(lock);
      continue;
    }
    // Entries are never erased, and a rehash moves no element, so the pointer
    // stays valid while the lock is released.
    entry->state = State::InFlight;
    s->m_InFlight++;

    lock.unlock();
    struct Longtail_StoredBlock* block = nullptr;
    int err = FetchBlock(s->m_Inner, hash, &block);
    lock.lock();

    s->m_InFlight--;
    Entry& e = *entry;
    SharedBlock* shared = (err || !block) ? nullptr : NewShared(block);
    if (!shared) {
      if (block && block->Dispose) block->Dispose(block);
      e.state = State::Idle;
      e.failed = true;
    } else {
      e.downloads++;
      if (e.downloads > 1) s->m_Stats.refetched++;
      s->m_Stats.prefetched++;
      s->m_DownloadedBytes += BlockBytes(block);
      s->m_DownloadedCount++;
      if (e.reads.empty() && e.waiters == 0) {
        // Every read it was fetched for was served meanwhile.
        s->m_Stats.unused++;
        ReleaseShared(shared);
        e.state = State::Idle;
      } else {
        Hold(s, e, hash, shared);
        e.untaken = true;
      }
    }
    s->m_ReadyCv.notify_all();
    s->m_WorkCv.notify_all();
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
    if (entry.state == State::Held && entry.shared) ReleaseShared(entry.shared);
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
  // The inner store gets each block once.
  std::vector<TLongtail_Hash> fresh;
  {
    std::lock_guard<std::mutex> lock(store->m_Mutex);
    const uint32_t start = (uint32_t)store->m_Plan.size();
    store->m_Plan.reserve(store->m_Plan.size() + block_count);
    store->m_Served.resize(store->m_Served.size() + block_count, 0);
    store->m_Stats.planned += block_count;
    for (uint32_t i = 0; i < block_count; ++i) {
      store->m_Plan.push_back(block_hashes[i]);
      auto [it, inserted] = store->m_Entries.try_emplace(block_hashes[i]);
      it->second.reads.push_back(start + i);
      if (inserted) fresh.push_back(block_hashes[i]);
    }
    if (block_count > 0) {
      store->m_Runs.insert_or_assign(start, Run{start});
      store->m_Stats.peak_streams = std::max<uint64_t>(store->m_Stats.peak_streams, store->m_Runs.size());
    }
    const size_t wanted = std::min<size_t>(store->m_ThreadCount, store->m_Entries.size());
    while (store->m_Threads.size() < wanted) {
      store->m_Threads.emplace_back(ReadAheadThread, store);
    }
  }
  store->m_WorkCv.notify_all();
  return store->m_Inner->PreflightGet(store->m_Inner, (uint32_t)fresh.size(), fresh.empty() ? nullptr : fresh.data(), optional_async_complete_api);
}

int GetStoredBlock(struct Longtail_BlockStoreAPI* api, uint64_t block_hash, struct Longtail_AsyncGetStoredBlockAPI* async_complete_api) {
  PrefetchBlockStore* store = (PrefetchBlockStore*)api;
  std::unique_lock<std::mutex> lock(store->m_Mutex);
  auto it = store->m_Entries.find(block_hash);
  if (it == store->m_Entries.end()) {
    store->m_Stats.direct++;
    lock.unlock();
    return store->m_Inner->GetStoredBlock(store->m_Inner, block_hash, async_complete_api);
  }
  Entry& e = it->second;
  TakeRead(store, e);

  if (e.state == State::InFlight) {
    store->m_Stats.waits++;
    e.waiters++;
    store->m_ReadyCv.wait(lock, [&] { return e.state != State::InFlight; });
    e.waiters--;
  }
  if (e.state == State::Held) {
    store->m_Stats.hits++;
    e.untaken = false;
    struct Longtail_StoredBlock* out = HandOut(store, e, block_hash);
    lock.unlock();
    store->m_WorkCv.notify_all();
    if (!out) return ENOMEM;
    async_complete_api->OnComplete(async_complete_api, out, 0);
    return 0;
  }

  // Not held: fetch it here; requests for it meanwhile wait for this one.
  e.state = State::InFlight;
  store->m_Stats.direct++;
  lock.unlock();
  store->m_WorkCv.notify_all();
  struct Longtail_StoredBlock* block = nullptr;
  int err = FetchBlock(store->m_Inner, block_hash, &block);
  lock.lock();

  if (err || !block) {
    e.state = State::Idle;
    lock.unlock();
    store->m_ReadyCv.notify_all();
    store->m_WorkCv.notify_all();
    return err ? err : EIO;
  }
  e.failed = false;
  e.downloads++;
  if (e.downloads > 1) store->m_Stats.refetched++;

  struct Longtail_StoredBlock* out = block;
  e.state = State::Idle;
  // Keep it for a request waiting for it, which takes it at once; or for a
  // later read, if the budget has room once blocks needed later are freed.
  const bool keep = e.waiters > 0 ||
                    (!e.reads.empty() && MakeRoom(store, BlockBytes(block), Distance(store, e)));
  if (keep) {
    SharedBlock* shared = NewShared(block);
    struct Longtail_StoredBlock* ref = shared ? NewRef(shared) : nullptr;
    if (ref) {
      Hold(store, e, block_hash, shared);
      out = ref;
    } else if (shared) {
      shared->block = nullptr;
      ReleaseShared(shared);
    }
  }
  lock.unlock();
  store->m_ReadyCv.notify_all();
  store->m_WorkCv.notify_all();
  async_complete_api->OnComplete(async_complete_api, out, 0);
  return 0;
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
  for (uint64_t hash : store->m_Held) {
    if (store->m_Entries.find(hash)->second.untaken) out_stats->unused++;
  }
}
