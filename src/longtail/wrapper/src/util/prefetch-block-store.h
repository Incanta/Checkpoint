#pragma once

#include <longtail.h>

#include <cstdint>
#include <string>

// A block store that downloads blocks ahead of the caller and keeps a block
// that will be asked for again.
//
// Longtail's WriteAssets passes PreflightGet its "plan": the block each of its
// reads will ask for, in the order its jobs run, one entry per read. A block
// shared by several files appears once for each read. The jobs then ask for
// blocks one at a time from their threads, and each request to a remote store
// blocks that thread for a whole download, so downloading, decompressing, and
// writing files take turns. This store downloads planned blocks on its own
// threads, within a byte budget, and hands each one over when it is asked for.
//
// The reads do not follow the plan as one sequence. A file that spans many
// blocks is written as a chain (each group of reads waits for the previous
// group's write), while other threads move on to the jobs after it, so
// requests advance through the plan as several streams. The store tracks each
// stream by the plan positions it asks for and reads ahead of every stream,
// giving the shallowest one the next download.
//
// A block that has a later planned read is kept after it is handed over, and
// requests share it. When the budget is full, the held block whose next read is
// furthest from any stream is taken out of memory first, and only to make room
// for a block needed sooner. A planned read that every stream has passed (a
// read the job system served from its own cache, above this store) no longer
// keeps a block.
//
// A block taken out of memory with a planned read left is written to a spill
// directory, once, and read back from there instead of downloaded again; its
// file is deleted after its last read. A block read back soon after it was
// written usually comes from the OS file cache. Blocks waiting to be written
// take at most as many bytes as the budget, or 16 MiB if that is more, so
// memory stays under the budget plus that (plus loads in progress). Without a
// spill directory, after a spill write fails, or while the blocks waiting to
// be written fill that bound, such a block is downloaded again.
//
// A request for a block that is not in memory is loaded on the caller's
// thread; one being loaded is waited for. Blocks outside the plan go straight
// to the inner store.
//
// The inner store is not owned. Disposing this store stops the read-ahead,
// waits for loads in progress, frees the blocks it holds, and deletes its
// spill files; blocks handed out stay valid until their holders dispose them.

struct PrefetchBlockStoreStats {
  uint64_t planned;     // planned reads (PreflightGet entries)
  uint64_t prefetched;  // blocks downloaded by the read-ahead
  uint64_t hits;        // requests served from a block in memory
  uint64_t waits;       // requests that waited for a load in progress
  uint64_t direct;      // requests the caller loaded (downloaded or read back)
  uint64_t refetched;   // downloads of a block that was downloaded before
  uint64_t evicted;     // blocks taken out of memory while a planned read remained
  uint64_t unused;      // read-ahead blocks freed without being asked for
  uint64_t spilled;     // blocks written to the spill directory
  uint64_t spill_loads; // blocks read back from the spill directory
  uint64_t spill_failed;  // spill writes that failed (spilling then stops)
  uint64_t peak_bytes;  // most bytes in memory at once (held, or waiting to be spilled)
  uint64_t peak_disk_bytes;  // most bytes in the spill directory at once
  uint64_t peak_streams;  // most request streams tracked at once
};

// `budget_bytes` bounds the bytes of blocks held; `thread_count` is the number
// of concurrent loads. Spill files go in a directory of this store's own under
// `optional_spill_root`, created on first use; null or empty turns spilling
// off. Returns null on allocation failure.
struct Longtail_BlockStoreAPI* CreatePrefetchBlockStoreAPI(
    struct Longtail_BlockStoreAPI* inner,
    uint64_t budget_bytes,
    uint32_t thread_count,
    const char* optional_spill_root);

// The read-ahead's budget in bytes: CHECKPOINT_PULL_PREFETCH_KIB when set,
// else CHECKPOINT_PULL_PREFETCH_MIB (default 512). 0 turns the read-ahead off.
uint64_t PrefetchBudgetBytes();

// The spill root for a pull into `local_root`: in the workspace's .checkpoint
// directory, which scans skip, on the disk the files are written to. Empty
// when CHECKPOINT_PULL_PREFETCH_SPILL is 0.
std::string PrefetchSpillRoot(const char* local_root);

void PrefetchBlockStore_GetStats(struct Longtail_BlockStoreAPI* store, struct PrefetchBlockStoreStats* out_stats);
