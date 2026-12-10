#include "../util/cancel.h"
#include "../util/env.h"
#include "../util/existing-content.h"
#include "../util/flush.h"
#include "../util/progress.h"
#include "../util/upload-queue.h"
#include "../util/upload-status.h"
#include "../util/version-index-io.h"
#include "main.h"
#include "../util/asset-path.h"

#include <atomic>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <utility>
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

// ---------------------------------------------------------------------------
// Batched, pipelined indexing and block writing.
//
// The files are split into batches of about CHECKPOINT_SUBMIT_BATCH_MIB bytes.
// Batch k+1 is indexed while batch k's blocks are built, so each file is read
// for its blocks soon after the indexer read it, while it is still in the page
// cache, and indexing and block building run at the same time.
//
// The batches' version indexes are merged into one version index, their new
// blocks into one store index (the /submit storeIndex part), and the blocks
// they reused plus the new ones into one block map. Blocks an earlier batch
// wrote count as present for the later ones, so a chunk shared between batches
// is uploaded once.
//
// A change runs as a single batch (one version index, one existing-content
// query, one Longtail_WriteContent) when it fits in one batch, when it names
// a path twice (the batches could not keep both entries), or when
// CHECKPOINT_SUBMIT_BATCH_MIB is 0.
// ---------------------------------------------------------------------------

static constexpr uint32_t DEFAULT_SUBMIT_BATCH_MIB = 1024;

// [start, start + count) ranges of `file_infos`, each holding about `budget`
// bytes. A file larger than the budget gets a batch of its own.
static std::vector<std::pair<uint32_t, uint32_t>> PlanSubmitBatches(
    const struct Longtail_FileInfos* file_infos,
    uint64_t budget) {
  std::vector<std::pair<uint32_t, uint32_t>> batches;
  const uint32_t count = file_infos->m_Count;
  bool single = budget == 0 || count == 0;
  if (!single) {
    // The batches are merged by path, so two entries with the same path would
    // collapse into one if they landed in different batches. A single batch
    // keeps them both.
    std::unordered_set<std::string> seen;
    seen.reserve(count);
    for (uint32_t i = 0; i < count && !single; ++i) {
      const char* path = &file_infos->m_PathData[file_infos->m_PathStartOffsets[i]];
      single = !seen.insert(path).second;
    }
  }
  if (single) {
    batches.emplace_back(0, count);
    return batches;
  }
  uint32_t start = 0;
  uint64_t bytes = 0;
  for (uint32_t i = 0; i < count; ++i) {
    const uint64_t size = file_infos->m_Sizes[i];
    if (i > start && bytes + size > budget) {
      batches.emplace_back(start, i - start);
      start = i;
      bytes = 0;
    }
    bytes += size;
  }
  batches.emplace_back(start, count - start);
  return batches;
}

// A copy of entries [start, start + count) of `src`, laid out the way SubmitSync
// lays out the full list. Free with Longtail_Free.
static struct Longtail_FileInfos* SliceFileInfos(
    const struct Longtail_FileInfos* src,
    uint32_t start,
    uint32_t count) {
  uint32_t path_data_size = 0;
  for (uint32_t i = 0; i < count; ++i) {
    path_data_size += (uint32_t)strlen(&src->m_PathData[src->m_PathStartOffsets[start + i]]) + 1;
  }
  const size_t size = sizeof(struct Longtail_FileInfos) +
                      sizeof(uint64_t) * count +
                      sizeof(uint32_t) * count +
                      sizeof(uint16_t) * count +
                      path_data_size;
  struct Longtail_FileInfos* out = (struct Longtail_FileInfos*)Longtail_Alloc("SubmitBatchFileInfos", size);
  if (!out) return 0;
  char* p = (char*)&out[1];
  out->m_Count = count;
  out->m_Sizes = (uint64_t*)p;
  p += sizeof(uint64_t) * count;
  out->m_PathStartOffsets = (uint32_t*)p;
  p += sizeof(uint32_t) * count;
  out->m_Permissions = (uint16_t*)p;
  p += sizeof(uint16_t) * count;
  out->m_PathData = p;
  uint32_t offset = 0;
  for (uint32_t i = 0; i < count; ++i) {
    const char* path = &src->m_PathData[src->m_PathStartOffsets[start + i]];
    const uint32_t length = (uint32_t)strlen(path) + 1;
    out->m_Sizes[i] = src->m_Sizes[start + i];
    out->m_Permissions[i] = src->m_Permissions[start + i];
    out->m_PathStartOffsets[i] = offset;
    memcpy(&out->m_PathData[offset], path, length);
    offset += length;
  }
  out->m_PathDataSize = offset;
  return out;
}

// Cancellation for the background indexer: it stops when the submit is
// cancelled, and when the batch loop gives up and no longer wants its result.
// Longtail only polls a cancel API that comes with a non-null token, and only
// treats ECANCELED as cancelled.
struct BatchCancelAPI {
  struct Longtail_CancelAPI m_API;
  WrapperAsyncHandle* m_Handle;
  std::atomic<int> m_Abort{0};
  explicit BatchCancelAPI(WrapperAsyncHandle* handle) : m_Handle(handle) {
    Longtail_MakeCancelAPI(this, Dispose, CreateToken, Cancel, IsCancelled, DisposeToken);
  }
  Longtail_CancelAPI_HCancelToken Token() { return (Longtail_CancelAPI_HCancelToken)this; }
  static void Dispose(struct Longtail_API*) {}
  static int CreateToken(struct Longtail_CancelAPI*, Longtail_CancelAPI_HCancelToken*) { return 0; }
  static int Cancel(struct Longtail_CancelAPI* api, Longtail_CancelAPI_HCancelToken) {
    ((BatchCancelAPI*)api)->m_Abort = 1;
    return 0;
  }
  static int IsCancelled(struct Longtail_CancelAPI* api, Longtail_CancelAPI_HCancelToken) {
    BatchCancelAPI* me = (BatchCancelAPI*)api;
    return (me->m_Abort.load() || me->m_Handle->canceled) ? ECANCELED : 0;
  }
  static int DisposeToken(struct Longtail_CancelAPI*, Longtail_CancelAPI_HCancelToken) { return 0; }
};

// Block-writing progress across every batch, so the bar fills once rather
// than once per batch. Each batch owns an equal share of the range.
struct BatchProgressAPI {
  struct Longtail_ProgressAPI m_API;
  WrapperAsyncHandle* m_Handle;
  uint32_t m_Batch = 0;
  uint32_t m_BatchCount = 1;
  static constexpr uint32_t SHARE = 1000;
  explicit BatchProgressAPI(WrapperAsyncHandle* handle) : m_Handle(handle) {
    Longtail_MakeProgressAPI(this, Dispose, OnProgress);
  }
  static void Dispose(struct Longtail_API*) {}
  static void OnProgress(struct Longtail_ProgressAPI* api, uint32_t total, uint32_t done) {
    BatchProgressAPI* me = (BatchProgressAPI*)api;
    const uint64_t within = total ? ((uint64_t)done * SHARE) / total : SHARE;
    me->m_Handle->progressTotal = me->m_BatchCount * SHARE;
    me->m_Handle->progressDone = me->m_Batch * SHARE + (uint32_t)(within > SHARE ? SHARE : within);
  }
};

// Merges `parts` into one store index, pairing neighbours each round so every
// block is copied about log2(parts) times rather than once per part. Takes
// ownership of every part, on success and on failure.
static int MergeStoreIndexes(std::vector<struct Longtail_StoreIndex*> parts, struct Longtail_StoreIndex** out) {
  *out = 0;
  if (parts.empty()) return Longtail_CreateStoreIndexFromBlocks(0, 0, out);
  int err = 0;
  while (parts.size() > 1 && !err) {
    std::vector<struct Longtail_StoreIndex*> next;
    next.reserve((parts.size() + 1) / 2);
    for (size_t i = 0; i < parts.size(); i += 2) {
      if (i + 1 == parts.size()) {
        next.push_back(parts[i]);
        continue;
      }
      struct Longtail_StoreIndex* merged = 0;
      if (!err) err = Longtail_MergeStoreIndex(parts[i], parts[i + 1], &merged);
      Longtail_Free(parts[i]);
      Longtail_Free(parts[i + 1]);
      if (merged) next.push_back(merged);
    }
    parts.swap(next);
  }
  if (err) {
    for (struct Longtail_StoreIndex* p : parts) Longtail_Free(p);
    return err;
  }
  *out = parts[0];
  return 0;
}

// The store index CreateMissingContent should treat as present for one batch:
// the store's answer for the batch (`existing`), plus every chunk of the batch
// that an earlier batch reused or wrote (`earlier_chunks`). Longtail only diffs
// chunk hashes against this index, so the earlier chunks go in as blocks built
// from the batch's own chunk list; the index is never stored or sent. Sets
// *out to `existing` itself when no earlier chunk is in the batch, and to a new
// index (free it) otherwise.
static int CreatePresentStoreIndex(
    struct Longtail_HashAPI* hash_api,
    const struct Longtail_StoreIndex* existing,
    const struct Longtail_VersionIndex* batch_index,
    const std::unordered_set<TLongtail_Hash>& earlier_chunks,
    uint32_t target_block_size,
    uint32_t max_chunks_per_block,
    const struct Longtail_StoreIndex** out,
    bool* out_owned) {
  *out = existing;
  *out_owned = false;
  if (earlier_chunks.empty()) return 0;

  std::vector<TLongtail_Hash> hashes;
  std::vector<uint32_t> sizes;
  const uint32_t chunk_count = *batch_index->m_ChunkCount;
  for (uint32_t i = 0; i < chunk_count; ++i) {
    if (earlier_chunks.count(batch_index->m_ChunkHashes[i])) {
      hashes.push_back(batch_index->m_ChunkHashes[i]);
      sizes.push_back(batch_index->m_ChunkSizes[i]);
    }
  }
  if (hashes.empty()) return 0;

  struct Longtail_StoreIndex* earlier = 0;
  int err = Longtail_CreateStoreIndex(
      hash_api, (uint32_t)hashes.size(), hashes.data(), sizes.data(), 0,
      target_block_size, max_chunks_per_block, &earlier);
  if (err) return err;
  struct Longtail_StoreIndex* present = 0;
  err = Longtail_MergeStoreIndex(existing, earlier, &present);
  Longtail_Free(earlier);
  if (err) return err;
  *out = present;
  *out_owned = true;
  return 0;
}

static void AddStoreIndexChunks(std::unordered_set<TLongtail_Hash>* set, const struct Longtail_StoreIndex* index) {
  const uint32_t count = *index->m_ChunkCount;
  for (uint32_t i = 0; i < count; ++i) set->insert(index->m_ChunkHashes[i]);
}

struct IndexAndWriteInputs {
  struct Longtail_StorageAPI* file_storage_api;
  struct Longtail_HashAPI* hash_api;
  struct Longtail_ChunkerAPI* chunker_api;
  struct Longtail_JobAPI* job_api;
  struct Longtail_BlockStoreAPI* store_block_store_api;
  struct Longtail_CancelAPI* cancel_api;
  Longtail_CancelAPI_HCancelToken cancel_token;
  struct UploadFailures* upload_failures;
  const char* LocalRootPath;
  const char* BackendUrl;
  const char* JWT;
  const struct Longtail_FileInfos* file_infos;
  const uint32_t* tags;
  uint32_t TargetChunkSize;
  uint32_t TargetBlockSize;
  uint32_t MaxChunksPerBlock;
  uint32_t MinBlockUsagePercent;
  bool EnableMmapIndexing;
  WrapperAsyncHandle* handle;
};

// Indexes the files and writes the blocks the store is missing, batch by
// batch (see above). On success returns the version index of every file, the
// store index of the blocks this submit wrote, and a store index of every
// block the version's chunks live in (reused or new: the block map). On
// failure returns an errno, sets *failed_step, and every output is null.
// Block uploads may still be queued on return; the caller drains them.
static int IndexAndWriteContent(
    const IndexAndWriteInputs& in,
    struct Longtail_VersionIndex** out_version_index,
    struct Longtail_StoreIndex** out_known_store_index,
    struct Longtail_StoreIndex** out_missing_store_index,
    std::string* failed_step) {
  *out_version_index = 0;
  *out_known_store_index = 0;
  *out_missing_store_index = 0;

  const uint64_t budget =
      (uint64_t)CheckpointEnvUint32("CHECKPOINT_SUBMIT_BATCH_MIB", DEFAULT_SUBMIT_BATCH_MIB, 0, 1u << 20) << 20;
  const std::vector<std::pair<uint32_t, uint32_t>> batches = PlanSubmitBatches(in.file_infos, budget);
  const uint32_t batch_count = (uint32_t)batches.size();
  WrapperAsyncHandle* handle = in.handle;

  struct Longtail_VersionIndex* version_index = 0;  // every batch so far
  // Each batch's store answer and the blocks it wrote, merged once after the
  // last batch into the block map and the new-block index.
  std::vector<struct Longtail_StoreIndex*> known_parts;
  std::vector<struct Longtail_StoreIndex*> missing_parts;
  // Every chunk of every block an earlier batch reused or wrote, so a later
  // batch counts them as present without re-reading the blocks.
  std::unordered_set<TLongtail_Hash> earlier_chunks;

  auto fail = [&](int err, const std::string& step) {
    Longtail_Free(version_index);
    for (struct Longtail_StoreIndex* p : known_parts) Longtail_Free(p);
    for (struct Longtail_StoreIndex* p : missing_parts) Longtail_Free(p);
    *failed_step = step;
    return err;
  };

  // Batch 0 is indexed in the foreground, reporting the "Indexing version"
  // step and its progress.
  struct Longtail_VersionIndex* batch_index = 0;
  {
    struct Longtail_FileInfos* slice = 0;
    const struct Longtail_FileInfos* infos = in.file_infos;
    if (batch_count > 1) {
      slice = SliceFileInfos(in.file_infos, batches[0].first, batches[0].second);
      if (!slice) return fail(ENOMEM, "Failed to create version index");
      infos = slice;
    }
    int err = ENOMEM;
    struct Longtail_ProgressAPI* progress = MakeProgressAPI("Indexing version", handle);
    if (progress) {
      SetHandleStep(handle, "Indexing version");
      err = Longtail_CreateVersionIndex(
          in.file_storage_api, in.hash_api, in.chunker_api, in.job_api, progress,
          in.cancel_api, in.cancel_token, in.LocalRootPath, infos, in.tags,
          in.TargetChunkSize, in.EnableMmapIndexing, &batch_index);
      SAFE_DISPOSE_API(progress);
    }
    Longtail_Free(slice);
    if (err) return fail(err, "Failed to create version index");
  }

  // The background indexer has workers of its own, so indexing the next batch
  // never waits behind block jobs, or they behind it.
  struct Longtail_JobAPI* index_job_api =
      batch_count > 1 ? Longtail_CreateBikeshedJobAPI(Longtail_GetCPUCount(), 0) : 0;
  if (batch_count > 1 && !index_job_api) {
    Longtail_Free(batch_index);
    return fail(ENOMEM, "Failed to create version index");
  }
  BatchCancelAPI index_cancel(handle);
  BatchProgressAPI write_progress(handle);
  write_progress.m_BatchCount = batch_count;

  int err = 0;
  std::string step;
  for (uint32_t b = 0; b < batch_count && !err; ++b) {
    // Start indexing the next batch while this one's blocks are built.
    struct Longtail_VersionIndex* next_index = 0;
    int next_err = 0;
    std::thread next_indexer;
    if (b + 1 < batch_count) {
      const std::pair<uint32_t, uint32_t> range = batches[b + 1];
      next_indexer = std::thread([&, range]() {
        struct Longtail_FileInfos* slice = SliceFileInfos(in.file_infos, range.first, range.second);
        if (!slice) {
          next_err = ENOMEM;
          return;
        }
        next_err = Longtail_CreateVersionIndex(
            in.file_storage_api, in.hash_api, in.chunker_api, index_job_api, 0,
            &index_cancel.m_API, index_cancel.Token(), in.LocalRootPath, slice,
            in.tags + range.first, in.TargetChunkSize, in.EnableMmapIndexing, &next_index);
        Longtail_Free(slice);
      });
    }

    // Which of this batch's chunks the store already has.
    SetHandleStep(handle, "Getting existing content");
    struct Longtail_StoreIndex* existing = 0;
    {
      const char* jwt_now = (handle->refreshedJwt[0] != '\0') ? handle->refreshedJwt : in.JWT;
      long status = 0;
      err = FetchExistingContent(
          in.BackendUrl, jwt_now,
          *batch_index->m_HashIdentifier,
          in.MinBlockUsagePercent,
          *batch_index->m_ChunkCount,
          batch_index->m_ChunkHashes,
          handle,
          &existing,
          &status);
      if (err && status == 404) {
        err = SyncGetExistingContent(
            in.store_block_store_api,
            *batch_index->m_ChunkCount,
            batch_index->m_ChunkHashes,
            in.MinBlockUsagePercent,
            &existing);
      }
    }
    if (err) step = "Failed to get existing content";

    // Chunks earlier batches reused or wrote count as present for this one.
    struct Longtail_StoreIndex* batch_missing = 0;
    if (!err) {
      SetHandleStep(handle, "Create missing store index");
      const struct Longtail_StoreIndex* present = 0;
      bool present_owned = false;
      err = CreatePresentStoreIndex(
          in.hash_api, existing, batch_index, earlier_chunks,
          in.TargetBlockSize, in.MaxChunksPerBlock, &present, &present_owned);
      if (!err) {
        err = Longtail_CreateMissingContent(
            in.hash_api, present, batch_index,
            in.TargetBlockSize, in.MaxChunksPerBlock, &batch_missing);
      }
      if (present_owned) Longtail_Free((void*)present);
      if (err) step = "Failed to create missing store index";
    }

    if (!err) {
      SetHandleStep(handle, "Creating store blocks");
      struct Longtail_ProgressAPI* progress = 0;
      if (batch_count == 1) {
        progress = MakeProgressAPI("Writing blocks", handle);
      } else {
        write_progress.m_Batch = b;
        progress = &write_progress.m_API;
      }
      if (progress) {
        err = Longtail_WriteContent(
            in.file_storage_api, in.store_block_store_api, in.job_api, progress,
            in.cancel_api, in.cancel_token, batch_missing, batch_index, in.LocalRootPath);
        if (batch_count == 1) SAFE_DISPOSE_API(progress);
      } else {
        err = ENOMEM;
      }
      if (err) step = "Failed to create store blocks";
    }

    // Record what this batch reused and wrote, for the batches after it and
    // for /submit.
    if (!err) {
      if (b + 1 < batch_count) {
        AddStoreIndexChunks(&earlier_chunks, existing);
        AddStoreIndexChunks(&earlier_chunks, batch_missing);
      }
      known_parts.push_back(existing);
      existing = 0;
      missing_parts.push_back(batch_missing);
      batch_missing = 0;
    }
    Longtail_Free(existing);
    Longtail_Free(batch_missing);

    // A block that failed to upload already dooms the submit; stop instead of
    // reading and uploading the rest of the change. The caller reports it.
    const bool upload_failed = !err && b + 1 < batch_count && in.upload_failures->Any();

    if (!err) {
      if (!version_index) {
        version_index = batch_index;
        batch_index = 0;
      } else {
        struct Longtail_VersionIndex* merged = 0;
        err = Longtail_MergeVersionIndex(version_index, batch_index, 0, 0, &merged);
        if (!err) {
          Longtail_Free(version_index);
          version_index = merged;
        } else {
          step = "Failed to create version index";
        }
      }
    }
    Longtail_Free(batch_index);
    batch_index = 0;

    if (next_indexer.joinable()) {
      if (err || upload_failed) {
        // Nobody wants the next batch any more.
        index_cancel.m_Abort = 1;
      } else {
        // Time spent here is time the blocks waited on the indexer.
        SetHandleStep(handle, "Indexing version");
      }
      next_indexer.join();
      if (!err && !upload_failed && next_err) {
        err = next_err;
        step = "Failed to create version index";
      }
      if (err || upload_failed || next_err) {
        Longtail_Free(next_index);
        next_index = 0;
      }
      batch_index = next_index;
    }

    if (upload_failed) {
      err = IsHandleCanceled(handle) ? ECANCELED : EIO;
      step = in.upload_failures->Describe();
    }
  }

  Longtail_Free(batch_index);
  SAFE_DISPOSE_API(index_job_api);

  if (err) return fail(err, step.empty() ? std::string("Failed to create store blocks") : step);

  // The block map is every block a batch reused or wrote; a block counted by
  // several batches appears once.
  struct Longtail_StoreIndex* known = 0;
  struct Longtail_StoreIndex* missing = 0;
  if (batch_count == 1) {
    known = known_parts[0];
    missing = missing_parts[0];
  } else {
    SetHandleStep(handle, "Create missing store index");
    err = MergeStoreIndexes(std::move(known_parts), &known);
    if (!err) {
      err = MergeStoreIndexes(std::move(missing_parts), &missing);
    } else {
      for (struct Longtail_StoreIndex* p : missing_parts) Longtail_Free(p);
    }
    known_parts.clear();
    missing_parts.clear();
    if (err) {
      Longtail_Free(known);
      Longtail_Free(version_index);
      *failed_step = "Failed to create missing store index";
      return err;
    }
  }

  *out_version_index = version_index;
  *out_known_store_index = known;
  *out_missing_store_index = missing;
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

  // The storage adapters upload from CloseFile, which cannot return an error,
  // so Longtail reports success for a block that never reached the store. The
  // adapter keeps the truth; nothing below may run if any upload failed, least
  // of all the /submit POST that creates the changelist. See upload-status.h.
  struct UploadFailures* upload_failures =
      (StorageType && strcmp(StorageType, "gateway") == 0)
          ? GatewayStorageAPI_GetUploadFailures(remote_storage_api)
          : S3StorageAPI_GetUploadFailures(remote_storage_api);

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

  // Index the files and write the blocks the store lacks, in batches that
  // overlap one batch's indexing with the previous one's blocks. See
  // IndexAndWriteContent.
  struct Longtail_StoreIndex* existing_remote_store_index = 0;
  struct Longtail_StoreIndex* remote_missing_store_index = 0;
  std::string failed_step;
  {
    IndexAndWriteInputs inputs;
    inputs.file_storage_api = file_storage_api;
    inputs.hash_api = hash_api;
    inputs.chunker_api = chunker_api;
    inputs.job_api = job_api;
    inputs.store_block_store_api = store_block_store_api;
    inputs.cancel_api = &cancel_api.m_API;
    inputs.cancel_token = cancel_token;
    inputs.upload_failures = upload_failures;
    inputs.LocalRootPath = LocalRootPath;
    inputs.BackendUrl = BackendUrl;
    inputs.JWT = JWT;
    inputs.file_infos = file_infos;
    inputs.tags = tags;
    inputs.TargetChunkSize = TargetChunkSize;
    inputs.TargetBlockSize = TargetBlockSize;
    inputs.MaxChunksPerBlock = MaxChunksPerBlock;
    inputs.MinBlockUsagePercent = MinBlockUsagePercent;
    inputs.EnableMmapIndexing = EnableMmapIndexing;
    inputs.handle = handle;
    err = IndexAndWriteContent(
        inputs,
        &source_version_index,
        &existing_remote_store_index,
        &remote_missing_store_index,
        &failed_step);
  }

  Longtail_Free(tags);
  Longtail_Free(file_infos);

  // Whatever happened, every queued upload finishes (or records its failure)
  // before the adapter is used synchronously again or disposed on an error
  // path below, since the queued uploads hold a pointer to it.
  SetHandleStep(handle, "Waiting for block uploads");
  upload_queue->Drain();
  set_upload_queue(nullptr);
  upload_queue.reset();

  if (err) {
    SetHandleStep(handle, failed_step.c_str());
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

  // A failed upload makes the whole submit fail; see upload_failures above.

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
