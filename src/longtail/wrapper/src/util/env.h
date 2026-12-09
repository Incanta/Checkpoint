#pragma once

// Tuning knobs read from the environment at the moment they are needed, so a
// host (the daemon, a test) can change them between calls.

#include <cstdint>
#include <cstdlib>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#endif

// The unsigned integer in environment variable `name`, or `fallback` when it
// is unset, not a number, or outside [min, max].
static inline uint32_t CheckpointEnvUint32(const char* name, uint32_t fallback, uint32_t min, uint32_t max) {
#ifdef _WIN32
  // The CRT's getenv reads a copy of the environment taken at startup, so it
  // misses a variable the host process (Node's process.env) set later.
  char buffer[32];
  DWORD length = GetEnvironmentVariableA(name, buffer, sizeof(buffer));
  if (length == 0 || length >= sizeof(buffer)) return fallback;
  const char* value = buffer;
#else
  const char* value = std::getenv(name);
#endif
  if (!value || !*value) return fallback;
  char* end = nullptr;
  unsigned long parsed = std::strtoul(value, &end, 10);
  if (end == value || *end != '\0' || parsed < min || parsed > max) return fallback;
  return (uint32_t)parsed;
}
