// env.h brings in windows.h, whose min and max macros would break std::min and
// std::max below.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "env.h"
#include "prefetch-block-store.h"

#include <filestorage/longtail_filestorage.h>

#include <errno.h>
#include <stdio.h>

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <deque>
#include <limits>
#include <map>
#include <mutex>
#include <new>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace {

constexpr uint64_t kNever = std::numeric_limits<uint64_t>::max();
// How far past the start of a run, in plan positions, the read-ahead looks.
constexpr uint32_t kMaxDepth = 4096;
// The least the blocks waiting to be written may take, whatever the budget.
constexpr uint64_t kMinSpillQueueBytes = 16ull << 20;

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

// Idle: not in memory (on disk if `on_disk`). InFlight: being downloaded or
// read back from disk. Held: in memory, within the budget. Spilling: in memory
// and queued to be written to disk, outside the budget.
enum class State { Idle, InFlight, Held, Spilling };

struct Entry {
  State state = State::Idle;
  SharedBlock* shared = nullptr;
  uint64_t bytes = 0;
  // The read-ahead's download failed; requests fetch it themselves.
  bool failed = false;
  // Downloaded by the read-ahead and not asked for since.
  bool untaken = false;
  // A copy is in the spill directory.
  bool on_disk = false;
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
  // The spill writer waits here for blocks to write.
  std::condition_variable m_SpillCv;
  std::vector<uint64_t> m_Plan;
  std::vector<uint8_t> m_Served;
  std::map<uint32_t, Run> m_Runs;
  std::unordered_map<uint64_t, Entry> m_Entries;
  std::vector<uint64_t> m_Held;
  uint64_t m_HeldBytes = 0;
  uint64_t m_SpillingBytes = 0;
  uint64_t m_DiskBytes = 0;
  uint32_t m_InFlight = 0;
  uint64_t m_DownloadedBytes = 0;
  uint64_t m_DownloadedCount = 0;
  bool m_Stop = false;
  std::vector<std::thread> m_Threads;
  PrefetchBlockStoreStats m_Stats{};

  // Spilling. Off when m_SpillDir is empty, and from the first write that
  // fails. Only the spill writer creates the directory.
  struct Longtail_StorageAPI* m_SpillStorage = nullptr;
  std::string m_SpillParent;
  std::string m_SpillDir;
  bool m_SpillDirReady = false;
  bool m_SpillBroken = false;
  std::deque<uint64_t> m_SpillQueue;
  std::thread m_SpillThread;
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

// ── Spill files ───────────────────────────────────────────────────────
// A spilled block is its serialized form (block index, then chunk data), the
// same layout Longtail_WriteStoredBlockToBuffer produces. These run without
// m_Mutex held.

std::string SpillPath(PrefetchBlockStore* s, uint64_t hash) {
  char name[32];
  snprintf(name, sizeof(name), "%016llx.blk", (unsigned long long)hash);
  char* path = Longtail_Storage_ConcatPath(s->m_SpillStorage, s->m_SpillDir.c_str(), name);
  if (!path) return std::string();
  std::string out(path);
  Longtail_Free(path);
  return out;
}

// Creates one directory whose parent exists. A file in its place is an error:
// Longtail's CreateDir on Windows retries forever when a parent is a file, so
// the levels are made one at a time from the top.
int CreateDirIfMissing(struct Longtail_StorageAPI* storage, const std::string& path) {
  if (Longtail_Storage_IsDir(storage, path.c_str())) return 0;
  if (Longtail_Storage_IsFile(storage, path.c_str())) return ENOTDIR;
  int err = Longtail_Storage_CreateDir(storage, path.c_str());
  if (err) return err;
  return Longtail_Storage_IsDir(storage, path.c_str()) ? 0 : ENOENT;
}

int WriteSpill(PrefetchBlockStore* s, uint64_t hash, const struct Longtail_StoredBlock* block) {
  if (!s->m_SpillDirReady) {
    // The workspace's state directory, then the spill root, then this store's
    // own directory.
    const size_t cut = s->m_SpillParent.find_last_of("/\\");
    int err = cut == std::string::npos ? 0 : CreateDirIfMissing(s->m_SpillStorage, s->m_SpillParent.substr(0, cut));
    if (!err) err = CreateDirIfMissing(s->m_SpillStorage, s->m_SpillParent);
    if (!err) err = CreateDirIfMissing(s->m_SpillStorage, s->m_SpillDir);
    if (err) return err;
    s->m_SpillDirReady = true;
  }
  const std::string path = SpillPath(s, hash);
  if (path.empty()) return ENOMEM;
  const uint32_t chunk_count = *block->m_BlockIndex->m_ChunkCount;
  const uint64_t index_size = Longtail_GetBlockIndexDataSize(chunk_count);
  const uint64_t data_size = block->m_BlockChunksDataSize;
  Longtail_StorageAPI_HOpenFile f = 0;
  int err = Longtail_Storage_OpenWriteFile(s->m_SpillStorage, path.c_str(), index_size + data_size, &f);
  if (err) return err;
  err = Longtail_Storage_Write(s->m_SpillStorage, f, 0, index_size, block->m_BlockIndex->m_BlockHash);
  if (!err && data_size > 0) {
    err = Longtail_Storage_Write(s->m_SpillStorage, f, index_size, data_size, block->m_BlockData);
  }
  Longtail_Storage_CloseFile(s->m_SpillStorage, f);
  if (err) Longtail_Storage_RemoveFile(s->m_SpillStorage, path.c_str());
  return err;
}

int DisposeSpillBlock(struct Longtail_StoredBlock* block) {
  Longtail_Free(block);
  return 0;
}

int ReadSpill(PrefetchBlockStore* s, uint64_t hash, struct Longtail_StoredBlock** out_block) {
  const std::string path = SpillPath(s, hash);
  if (path.empty()) return ENOMEM;
  Longtail_StorageAPI_HOpenFile f = 0;
  int err = Longtail_Storage_OpenReadFile(s->m_SpillStorage, path.c_str(), &f);
  if (err) return err;
  uint64_t size = 0;
  err = Longtail_Storage_GetSize(s->m_SpillStorage, f, &size);
  struct Longtail_StoredBlock* block = nullptr;
  if (!err) {
    // One allocation, as Longtail_ReadStoredBlockFromBuffer makes, read into
    // directly.
    const size_t mem_size = Longtail_GetStoredBlockSize((size_t)size);
    block = (struct Longtail_StoredBlock*)Longtail_Alloc("PrefetchBlockStore", mem_size);
    if (!block) err = ENOMEM;
    if (!err) {
      void* data = &((uint8_t*)block)[mem_size - size];
      err = Longtail_Storage_Read(s->m_SpillStorage, f, 0, size, data);
      if (!err) err = Longtail_InitStoredBlockFromData(block, data, (size_t)size);
    }
  }
  Longtail_Storage_CloseFile(s->m_SpillStorage, f);
  if (err) {
    if (block) Longtail_Free(block);
    return err;
  }
  block->Dispose = DisposeSpillBlock;
  *out_block = block;
  return 0;
}

// Everything below runs with m_Mutex held.

bool SpillOn(PrefetchBlockStore* s) {
  return !s->m_SpillDir.empty() && !s->m_SpillBroken;
}

// Whether a block of `bytes` fits among those waiting to be written: as many
// bytes as the budget, and at least kMinSpillQueueBytes so a small budget
// still spills more than one block at a time.
bool SpillRoom(PrefetchBlockStore* s, uint64_t bytes) {
  return s->m_SpillingBytes + bytes <= std::max(s->m_Budget, kMinSpillQueueBytes);
}

void DropSpillFile(PrefetchBlockStore* s, Entry& e, uint64_t hash) {
  if (!e.on_disk) return;
  e.on_disk = false;
  s->m_DiskBytes -= e.bytes;
  const std::string path = SpillPath(s, hash);
  if (!path.empty()) Longtail_Storage_RemoveFile(s->m_SpillStorage, path.c_str());
}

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

// Runs that had looked past one of the entry's reads look at it again, now
// that it needs loading.
void ResetAhead(PrefetchBlockStore* s, const Entry& e) {
  for (uint32_t r : e.reads) {
    auto run = RunOf(s, r);
    if (run != s->m_Runs.end() && run->second.ahead > r) run->second.ahead = r;
  }
}

void NotePeak(PrefetchBlockStore* s) {
  s->m_Stats.peak_bytes = std::max(s->m_Stats.peak_bytes, s->m_HeldBytes + s->m_SpillingBytes);
}

void Hold(PrefetchBlockStore* s, Entry& e, uint64_t hash, SharedBlock* shared) {
  e.shared = shared;
  e.bytes = BlockBytes(shared->block);
  e.state = State::Held;
  s->m_HeldBytes += e.bytes;
  s->m_Held.push_back(hash);
  NotePeak(s);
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

// Queues a block in memory to be written to the spill directory; it stays
// readable from memory until it is written.
void QueueSpill(PrefetchBlockStore* s, Entry& e, uint64_t hash, SharedBlock* shared) {
  e.shared = shared;
  e.bytes = BlockBytes(shared->block);
  e.state = State::Spilling;
  s->m_SpillingBytes += e.bytes;
  s->m_SpillQueue.push_back(hash);
  NotePeak(s);
  s->m_SpillCv.notify_one();
}

// Takes a held block out of memory. One with a planned read left is spilled
// to disk, unless a copy is there already or spilling is off.
void Evict(PrefetchBlockStore* s, Entry& e, uint64_t hash) {
  if (e.untaken) s->m_Stats.unused++;
  SharedBlock* shared = Unhold(s, e, hash);
  if (e.reads.empty()) {
    ReleaseShared(shared);
    DropSpillFile(s, e, hash);
    return;
  }
  s->m_Stats.evicted++;
  // Blocks waiting to be written stay within a bound of their own.
  if (!e.on_disk && SpillOn(s) && SpillRoom(s, e.bytes)) {
    QueueSpill(s, e, hash, shared);
    return;
  }
  ReleaseShared(shared);
  ResetAhead(s, e);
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

// Makes room for `bytes` more by taking out held blocks needed later than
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

bool NeedsLoad(PrefetchBlockStore* s, uint32_t pos) {
  Entry& e = s->m_Entries.find(s->m_Plan[pos])->second;
  if (e.state != State::Idle || (e.failed && !e.on_disk)) return false;
  return std::binary_search(e.reads.begin(), e.reads.end(), pos);
}

// The next block to load: the first one not in memory in the run that has the
// least loaded ahead of its start, so every stream gets blocks in turn.
bool PickLoad(PrefetchBlockStore* s, uint64_t* out_hash, Entry** out_entry) {
  const uint32_t plan_size = (uint32_t)s->m_Plan.size();
  for (;;) {
    std::map<uint32_t, Run>::iterator pick = s->m_Runs.end();
    for (auto it = s->m_Runs.begin(); it != s->m_Runs.end(); ++it) {
      const uint32_t start = it->first;
      uint32_t& ahead = it->second.ahead;
      ahead = std::max(ahead, start);
      while (ahead < plan_size && !s->m_Served[ahead] && ahead - start < kMaxDepth && !NeedsLoad(s, ahead)) {
        ahead++;
      }
      if (ahead >= plan_size || s->m_Served[ahead] || ahead - start >= kMaxDepth) continue;
      if (pick == s->m_Runs.end() || ahead - start < pick->second.ahead - pick->first) pick = it;
    }
    if (pick == s->m_Runs.end()) return false;

    const uint64_t depth = pick->second.ahead - pick->first;
    const uint64_t average = s->m_DownloadedCount ? s->m_DownloadedBytes / s->m_DownloadedCount : 0;
    const uint64_t incoming = average * s->m_InFlight;
    if (s->m_HeldBytes + incoming >= s->m_Budget) {
      // Room only by taking out a block needed later than this one.
      uint64_t victim = 0;
      uint64_t victim_distance = 0;
      if (!FurthestHeld(s, &victim, &victim_distance) || victim_distance <= depth) return false;
      Evict(s, s->m_Entries.find(victim)->second, victim);
      continue;
    }
    // Blocks being spilled still take memory until they are written.
    if (s->m_HeldBytes + s->m_SpillingBytes + incoming >= s->m_Budget) return false;

    const uint64_t hash = s->m_Plan[pick->second.ahead];
    pick->second.ahead++;
    *out_hash = hash;
    *out_entry = &s->m_Entries.find(hash)->second;
    return true;
  }
}

// Hands a block in memory to a request, and lets go of it after its last
// planned read once no other request waits for it.
struct Longtail_StoredBlock* HandOut(PrefetchBlockStore* s, Entry& e, uint64_t hash) {
  if (e.state == State::Spilling || !e.reads.empty() || e.waiters > 0) return NewRef(e.shared);
  SharedBlock* shared = Unhold(s, e, hash);
  DropSpillFile(s, e, hash);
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

// Loads a block from disk if a copy is there, else from the inner store; a
// disk copy that cannot be read is dropped. Called without m_Mutex held.
int LoadBlock(PrefetchBlockStore* s, uint64_t hash, bool from_disk, bool* out_from_disk, struct Longtail_StoredBlock** out_block) {
  if (from_disk) {
    if (ReadSpill(s, hash, out_block) == 0) {
      *out_from_disk = true;
      return 0;
    }
    *out_block = nullptr;
  }
  *out_from_disk = false;
  return FetchBlock(s->m_Inner, hash, out_block);
}

// Records a finished load of `e`'s block.
void CountLoad(PrefetchBlockStore* s, Entry& e, uint64_t hash, bool tried_disk, bool from_disk, struct Longtail_StoredBlock* block) {
  if (tried_disk && !from_disk) {
    // The disk copy is unreadable; it is not used again.
    DropSpillFile(s, e, hash);
  }
  if (from_disk) {
    s->m_Stats.spill_loads++;
    return;
  }
  e.downloads++;
  if (e.downloads > 1) s->m_Stats.refetched++;
  s->m_DownloadedBytes += BlockBytes(block);
  s->m_DownloadedCount++;
}

void ReadAheadThread(PrefetchBlockStore* s) {
  std::unique_lock<std::mutex> lock(s->m_Mutex);
  for (;;) {
    if (s->m_Stop) return;
    uint64_t hash = 0;
    Entry* entry = nullptr;
    if (!PickLoad(s, &hash, &entry)) {
      s->m_WorkCv.wait(lock);
      continue;
    }
    // Entries are never erased, and a rehash moves no element, so the pointer
    // stays valid while the lock is released.
    entry->state = State::InFlight;
    s->m_InFlight++;
    const bool tried_disk = entry->on_disk;

    lock.unlock();
    struct Longtail_StoredBlock* block = nullptr;
    bool from_disk = false;
    int err = LoadBlock(s, hash, tried_disk, &from_disk, &block);
    lock.lock();

    s->m_InFlight--;
    Entry& e = *entry;
    SharedBlock* shared = (err || !block) ? nullptr : NewShared(block);
    if (!shared) {
      if (block && block->Dispose) block->Dispose(block);
      if (tried_disk) DropSpillFile(s, e, hash);
      e.state = State::Idle;
      e.failed = true;
    } else {
      CountLoad(s, e, hash, tried_disk, from_disk, block);
      if (!from_disk) s->m_Stats.prefetched++;
      if (e.reads.empty() && e.waiters == 0) {
        // Every read it was loaded for was served meanwhile.
        s->m_Stats.unused++;
        ReleaseShared(shared);
        DropSpillFile(s, e, hash);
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

void SpillThread(PrefetchBlockStore* s) {
  std::unique_lock<std::mutex> lock(s->m_Mutex);
  for (;;) {
    s->m_SpillCv.wait(lock, [&] { return s->m_Stop || !s->m_SpillQueue.empty(); });
    if (s->m_Stop) return;
    const uint64_t hash = s->m_SpillQueue.front();
    s->m_SpillQueue.pop_front();
    Entry& e = s->m_Entries.find(hash)->second;
    SharedBlock* shared = e.shared;
    // Not written when its reads are done, or once a write has failed.
    const bool needed = !e.reads.empty() && !s->m_SpillBroken;

    // Only this thread moves an entry out of Spilling, so the block stays put.
    lock.unlock();
    const int err = needed ? WriteSpill(s, hash, shared->block) : ECANCELED;
    lock.lock();

    e.shared = nullptr;
    e.state = State::Idle;
    s->m_SpillingBytes -= e.bytes;
    if (!err) {
      e.on_disk = true;
      s->m_DiskBytes += e.bytes;
      s->m_Stats.spilled++;
      s->m_Stats.peak_disk_bytes = std::max(s->m_Stats.peak_disk_bytes, s->m_DiskBytes);
      if (e.reads.empty() && e.waiters == 0) DropSpillFile(s, e, hash);
    } else if (err != ECANCELED) {
      // Disk full or not writable: later blocks are downloaded again instead.
      s->m_SpillBroken = true;
      s->m_Stats.spill_failed++;
    }
    ReleaseShared(shared);
    ResetAhead(s, e);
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
  store->m_SpillCv.notify_all();
  for (auto& thread : store->m_Threads) thread.join();
  if (store->m_SpillThread.joinable()) store->m_SpillThread.join();
  for (auto& [hash, entry] : store->m_Entries) {
    if ((entry.state == State::Held || entry.state == State::Spilling) && entry.shared) ReleaseShared(entry.shared);
    if (entry.on_disk) DropSpillFile(store, entry, hash);
  }
  if (store->m_SpillDirReady) {
    Longtail_Storage_RemoveDir(store->m_SpillStorage, store->m_SpillDir.c_str());
    // Fails while another pull spills there too, which is fine.
    Longtail_Storage_RemoveDir(store->m_SpillStorage, store->m_SpillParent.c_str());
  }
  if (store->m_SpillStorage) store->m_SpillStorage->m_API.Dispose(&store->m_SpillStorage->m_API);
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
    if (!store->m_SpillDir.empty() && !store->m_SpillThread.joinable() && block_count > 0) {
      store->m_SpillThread = std::thread(SpillThread, store);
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
  if (e.state == State::Held || e.state == State::Spilling) {
    store->m_Stats.hits++;
    e.untaken = false;
    struct Longtail_StoredBlock* out = HandOut(store, e, block_hash);
    lock.unlock();
    store->m_WorkCv.notify_all();
    if (!out) return ENOMEM;
    async_complete_api->OnComplete(async_complete_api, out, 0);
    return 0;
  }

  // Not in memory: load it here; requests for it meanwhile wait for this one.
  e.state = State::InFlight;
  store->m_Stats.direct++;
  const bool tried_disk = e.on_disk;
  lock.unlock();
  store->m_WorkCv.notify_all();
  struct Longtail_StoredBlock* block = nullptr;
  bool from_disk = false;
  int err = LoadBlock(store, block_hash, tried_disk, &from_disk, &block);
  lock.lock();

  if (err || !block) {
    if (tried_disk) DropSpillFile(store, e, block_hash);
    e.state = State::Idle;
    lock.unlock();
    store->m_ReadyCv.notify_all();
    store->m_WorkCv.notify_all();
    return err ? err : EIO;
  }
  e.failed = false;
  CountLoad(store, e, block_hash, tried_disk, from_disk, block);

  struct Longtail_StoredBlock* out = block;
  e.state = State::Idle;
  if (e.reads.empty() && e.waiters == 0) {
    DropSpillFile(store, e, block_hash);
  } else {
    // Keep it for a request waiting for it, which takes it at once; or for a
    // later read, if the budget has room once blocks needed later are taken
    // out. Otherwise a later read finds it on disk, written now if it is not
    // there yet and the blocks waiting to be written fit in the budget too.
    const uint64_t bytes = BlockBytes(block);
    const bool keep = e.waiters > 0 || MakeRoom(store, bytes, Distance(store, e));
    const bool spill = !keep && !e.on_disk && SpillOn(store) && SpillRoom(store, bytes);
    if (keep || spill) {
      SharedBlock* shared = NewShared(block);
      struct Longtail_StoredBlock* ref = shared ? NewRef(shared) : nullptr;
      if (ref) {
        if (keep) {
          Hold(store, e, block_hash, shared);
        } else {
          store->m_Stats.evicted++;
          QueueSpill(store, e, block_hash, shared);
        }
        out = ref;
      } else if (shared) {
        shared->block = nullptr;
        ReleaseShared(shared);
      }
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
    uint32_t thread_count,
    const char* optional_spill_root) {
  void* mem = Longtail_Alloc("PrefetchBlockStore", sizeof(PrefetchBlockStore));
  if (!mem) return nullptr;
  PrefetchBlockStore* store = new (mem) PrefetchBlockStore();
  store->m_Inner = inner;
  store->m_Budget = budget_bytes;
  store->m_ThreadCount = thread_count > 0 ? thread_count : 1;
  if (optional_spill_root && optional_spill_root[0] != '\0') {
    store->m_SpillStorage = Longtail_CreateFSStorageAPI();
    if (store->m_SpillStorage) {
      store->m_SpillParent = optional_spill_root;
      // Its own directory, so pulls that run at once keep apart.
      char name[48];
      snprintf(name, sizeof(name), "%llx-%llx",
               (unsigned long long)std::hash<std::thread::id>{}(std::this_thread::get_id()),
               (unsigned long long)(uintptr_t)store);
      char* dir = Longtail_Storage_ConcatPath(store->m_SpillStorage, optional_spill_root, name);
      if (dir) {
        store->m_SpillDir = dir;
        Longtail_Free(dir);
      }
    }
  }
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

uint64_t PrefetchBudgetBytes() {
  // UINT32_MAX marks the finer setting as unset.
  const uint32_t kib = CheckpointEnvUint32("CHECKPOINT_PULL_PREFETCH_KIB", UINT32_MAX, 0, 1u << 26);
  if (kib != UINT32_MAX) return (uint64_t)kib << 10;
  return (uint64_t)CheckpointEnvUint32("CHECKPOINT_PULL_PREFETCH_MIB", 512, 0, 1u << 16) << 20;
}

std::string PrefetchSpillRoot(const char* local_root) {
  if (!local_root || local_root[0] == '\0') return std::string();
  if (CheckpointEnvUint32("CHECKPOINT_PULL_PREFETCH_SPILL", 1, 0, 1) == 0) return std::string();
  std::string root(local_root);
  while (root.size() > 1 && (root.back() == '/' || root.back() == '\\')) root.pop_back();
  return root + "/.checkpoint/pull-spill";
}

void PrefetchBlockStore_GetStats(struct Longtail_BlockStoreAPI* api, struct PrefetchBlockStoreStats* out_stats) {
  PrefetchBlockStore* store = (PrefetchBlockStore*)api;
  std::lock_guard<std::mutex> lock(store->m_Mutex);
  *out_stats = store->m_Stats;
  for (uint64_t hash : store->m_Held) {
    if (store->m_Entries.find(hash)->second.untaken) out_stats->unused++;
  }
}
