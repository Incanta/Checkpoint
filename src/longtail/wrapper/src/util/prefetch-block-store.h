#pragma once

#include <longtail.h>

#include <cstdint>

// A block store that downloads blocks ahead of the caller.
//
// Longtail_ChangeVersion names every block it will need, in store-index
// order, through PreflightGet, then asks for them one at a time from its job
// threads. Each request to a remote store blocks that thread for a whole
// download, so with one job thread per CPU, downloading, decompressing, and
// writing files take turns. This store starts downloading the preflighted
// blocks on its own threads as soon as they are named, keeps up to a byte
// budget of them ready, and hands each one over when it is asked for.
//
// Requests do not have to arrive in preflight order. A block asked for before
// its download started is fetched by the caller directly and skipped by the
// read-ahead; one being downloaded is waited for; one already handed over (a
// second request for the same block) goes to the inner store again. Every
// preflighted block is eventually asked for, so blocks waiting in the budget
// are always handed over in the end.
//
// The inner store is not owned. Disposing this store stops the read-ahead,
// waits for downloads in progress, and frees blocks never asked for.

struct PrefetchBlockStoreStats {
  uint64_t prefetched;  // blocks downloaded by the read-ahead
  uint64_t hits;        // requests served from a ready block
  uint64_t waits;       // requests that waited for a download in progress
  uint64_t direct;      // requests fetched from the inner store by the caller
  uint64_t unused;      // read-ahead blocks freed without being asked for
  uint64_t peak_bytes;  // most bytes held ready at once
};

// `budget_bytes` bounds the bytes of ready blocks held; `thread_count` is the
// number of concurrent downloads. Returns null on allocation failure.
struct Longtail_BlockStoreAPI* CreatePrefetchBlockStoreAPI(
    struct Longtail_BlockStoreAPI* inner,
    uint64_t budget_bytes,
    uint32_t thread_count);

void PrefetchBlockStore_GetStats(struct Longtail_BlockStoreAPI* store, struct PrefetchBlockStoreStats* out_stats);
