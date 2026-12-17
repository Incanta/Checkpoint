#include <cstdlib>
#include <cstring>
#include <string>

#include "../util/verifying-block-store.h"
#include "main.h"

// One stored block, checked on request: the core server's answer when a client
// reports a block it found damaged. Same check as a pull makes as it reads
// (see verifying-block-store.h), on the block file's bytes as stored.

/**
 * Parses "0x" and up to 16 hex digits into a block hash. Returns false for
 * anything else.
 */
DLL_EXPORT bool Wrapper_ParseBlockHash(const char* text, uint64_t* out_hash) {
  if (!text || text[0] != '0' || (text[1] != 'x' && text[1] != 'X')) return false;
  const char* digits = text + 2;
  const size_t len = strlen(digits);
  if (len == 0 || len > 16) return false;
  for (size_t i = 0; i < len; ++i) {
    const char c = digits[i];
    const bool hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
    if (!hex) return false;
  }
  *out_hash = strtoull(digits, nullptr, 16);
  return true;
}

/**
 * Checks a block file's bytes against the block hash it is stored under,
 * computing hashes with expected_hash_identifier (the repo's hash type; 0
 * for the block header's own, see CheckStoredBlock).
 * Returns 0 for a sound block, 1 for a damaged one (with what is wrong in
 * `out_problem`), or an errno when the check itself could not run.
 */
DLL_EXPORT int Wrapper_CheckBlockData(
    uint32_t expected_hash_identifier,
    uint64_t block_hash,
    const void* data,
    size_t size,
    char* out_problem,
    size_t problem_capacity) {
  if (out_problem && problem_capacity) out_problem[0] = '\0';
  struct Longtail_HashRegistryAPI* hash_registry = Longtail_CreateFullHashRegistry();
  struct Longtail_CompressionRegistryAPI* compression_registry = Longtail_CreateFullCompressionRegistry();
  if (!hash_registry || !compression_registry) {
    SAFE_DISPOSE_API(compression_registry);
    SAFE_DISPOSE_API(hash_registry);
    return ENOMEM;
  }
  const std::string problem = verifying_block_store::CheckBlockData(
      hash_registry, compression_registry, expected_hash_identifier, block_hash, data, size);
  SAFE_DISPOSE_API(compression_registry);
  SAFE_DISPOSE_API(hash_registry);
  if (problem.empty()) return 0;
  if (out_problem && problem_capacity) {
    snprintf(out_problem, problem_capacity, "%s", problem.c_str());
  }
  return 1;
}
