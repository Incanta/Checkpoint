#pragma once

#include <longtail.h>

#include <cstdint>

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
// furthest from any stream is freed first, and only to make room for a block
// needed sooner. A planned read that every stream has passed (a read the job
// system served from its own cache, above this store) no longer keeps a block.
//
// A request for a block that is not held is fetched on the caller's thread;
// one being downloaded is waited for. Blocks outside the plan go straight to
// the inner store.
//
// The inner store is not owned. Disposing this store stops the read-ahead,
// waits for downloads in progress, and frees the blocks it holds; blocks
// handed out stay valid until their holders dispose them.

struct PrefetchBlockStoreStats {
  uint64_t planned;     // planned reads (PreflightGet entries)
  uint64_t prefetched;  // blocks downloaded by the read-ahead
  uint64_t hits;        // requests served from a held block
  uint64_t waits;       // requests that waited for a download in progress
  uint64_t direct;      // requests fetched from the inner store by the caller
  uint64_t refetched;   // downloads of a block that was downloaded before
  uint64_t evicted;     // held blocks freed while a planned read remained
  uint64_t unused;      // read-ahead blocks freed without being asked for
  uint64_t peak_bytes;  // most bytes held at once
  uint64_t peak_streams;  // most request streams tracked at once
};

// `budget_bytes` bounds the bytes of blocks held; `thread_count` is the number
// of concurrent downloads. Returns null on allocation failure.
struct Longtail_BlockStoreAPI* CreatePrefetchBlockStoreAPI(
    struct Longtail_BlockStoreAPI* inner,
    uint64_t budget_bytes,
    uint32_t thread_count);

void PrefetchBlockStore_GetStats(struct Longtail_BlockStoreAPI* store, struct PrefetchBlockStoreStats* out_stats);
