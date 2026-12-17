#pragma once

#include <longtail.h>

#include <string>

#include "../exposed/wrapper-handle.h"

// A block store that checks every block it hands out against the hashes that
// name it.
//
// Nothing else checks what a block holds. A block's name is the hash of its
// list of chunk hashes, and readers take each chunk's place in the block from
// the block's own header and copy its bytes out. A block whose header claims
// chunks its data does not hold would therefore be written into files as is,
// and so would one stored under another block's name. Anyone who can write
// blocks to the store can make such a block, and a block the dedup index
// lists is reused by everyone who submits the same content.
//
// This store sits directly above decompression, so it sees each block's
// chunks as they will be written, and below the read-ahead and the LRU, so a
// block is checked once per fetch however many reads share it. A block that
// fails is not handed out: the read fails with EBADMSG, the block is recorded
// on the handle (the first one, for the caller to report), and its copy in the
// local block cache, if any, is deleted so the next pull fetches it again.

namespace verifying_block_store {

/**
 * Checks a decompressed block against the hash it was asked for: its header
 * must name that block, its chunk hash list must hash to that name, its chunk
 * sizes must add up to its data, and every chunk must hash to its entry in the
 * list. The hashes are computed with expected_hash_identifier, the repo's
 * hash type, and a header naming another type fails: a forger who could pick
 * the type would pick one that is not cryptographic. 0 means unknown, and
 * then the header's own type is used. Returns an empty string for a sound
 * block, otherwise what is wrong.
 */
std::string CheckStoredBlock(
    struct Longtail_HashRegistryAPI* hash_registry,
    uint32_t expected_hash_identifier,
    TLongtail_Hash expected_block_hash,
    const struct Longtail_StoredBlock* stored_block);

/**
 * The same check on a block file's bytes as stored (compressed or not), for a
 * server asked to look at one block: parses it, decompresses it within the
 * bounds the compress block store enforces, and checks it as above. Returns an
 * empty string for a sound block, otherwise what is wrong.
 */
std::string CheckBlockData(
    struct Longtail_HashRegistryAPI* hash_registry,
    struct Longtail_CompressionRegistryAPI* compression_registry,
    uint32_t expected_hash_identifier,
    TLongtail_Hash expected_block_hash,
    const void* data,
    size_t size);

/** "0x" and the block hash as 16 hex digits, the way block file names spell it. */
std::string BlockHashText(TLongtail_Hash block_hash);

}  // namespace verifying_block_store

// `inner` must hand out decompressed blocks. `optional_cache_storage` and
// `optional_cache_path` name the local block cache below `inner`, whose copy
// of a damaged block is deleted. Neither the inner store nor the hash registry
// is owned. `handle` may be null. Returns null on allocation failure.
struct Longtail_BlockStoreAPI* CreateVerifyingBlockStoreAPI(
    struct Longtail_BlockStoreAPI* inner,
    struct Longtail_HashRegistryAPI* hash_registry,
    WrapperAsyncHandle* handle,
    struct Longtail_StorageAPI* optional_cache_storage,
    const char* optional_cache_path);

// Sets the hash type blocks must use, once the caller knows it from the
// version index (0, the initial value, means unknown: see CheckStoredBlock).
void VerifyingBlockStore_SetHashIdentifier(struct Longtail_BlockStoreAPI* store, uint32_t hash_identifier);

// When a read failed, the step to report: the damaged block, if the verifying
// store found one, otherwise `step`. Also sets the handle's error to EBADMSG
// for a damaged block, since that is what the read really failed on.
void SetHandleReadFailureStep(WrapperAsyncHandle* handle, const char* step);
