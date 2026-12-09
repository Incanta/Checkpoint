#pragma once

// A pool of upload threads for the object storage adapters (gateway and S3).
//
// Without it, a block's PUT runs inside CloseFile on the Longtail worker that
// built the block, so that worker sits idle for the whole round trip instead of
// reading and compressing the next block. With only one worker per core, a
// submit's "Creating store blocks" stage ran at 30-50% CPU.
//
// With a queue attached, CloseFile hands the finished buffer to these threads
// and returns at once. The queue is bounded by bytes (queued plus in flight),
// not by count: when it is full, CloseFile blocks until an upload finishes,
// which slows block building to the pace the network can take.
//
// A queued upload records its own failure on the adapter's UploadFailures, so
// callers keep the rule in upload-status.h: Drain() first, then check the
// failures, and only then treat the writes as done.

#include <condition_variable>
#include <cstdint>
#include <cstdlib>
#include <deque>
#include <functional>
#include <mutex>
#include <thread>
#include <utility>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#endif

class UploadQueue {
 public:
  // Defaults: enough uploads in flight to hide a LAN or WAN round trip, and a
  // memory ceiling a desktop daemon can afford. Overridable for tuning with
  // CHECKPOINT_UPLOAD_THREADS and CHECKPOINT_UPLOAD_MAX_MIB.
  static constexpr uint32_t DEFAULT_THREADS = 16;
  static constexpr uint64_t DEFAULT_MAX_BYTES = 256ull * 1024 * 1024;

  static uint32_t ThreadsFromEnv() {
    return EnvOr("CHECKPOINT_UPLOAD_THREADS", DEFAULT_THREADS, 1, 256);
  }

  static uint64_t MaxBytesFromEnv() {
    return (uint64_t)EnvOr("CHECKPOINT_UPLOAD_MAX_MIB", (uint32_t)(DEFAULT_MAX_BYTES >> 20), 8, 16384) << 20;
  }

  UploadQueue(uint32_t threads, uint64_t max_bytes) : m_MaxBytes(max_bytes) {
    if (threads == 0) threads = 1;
    m_Threads.reserve(threads);
    for (uint32_t i = 0; i < threads; ++i) {
      m_Threads.emplace_back([this]() { Run(); });
    }
  }

  ~UploadQueue() {
    {
      std::unique_lock<std::mutex> lock(m_Mutex);
      m_Stopping = true;
    }
    m_HasWork.notify_all();
    // Workers finish everything already queued before they exit, so no upload
    // that CloseFile accepted is ever dropped.
    for (auto& t : m_Threads) {
      t.join();
    }
  }

  UploadQueue(const UploadQueue&) = delete;
  UploadQueue& operator=(const UploadQueue&) = delete;

  // Queues `work`, which uploads `bytes` bytes. Blocks while the queue holds
  // more than its ceiling. One upload larger than the whole ceiling is still
  // accepted once the queue is empty, so nothing can wait forever.
  void Enqueue(uint64_t bytes, std::function<void()> work) {
    std::unique_lock<std::mutex> lock(m_Mutex);
    m_HasRoom.wait(lock, [&]() { return m_Bytes == 0 || m_Bytes + bytes <= m_MaxBytes; });
    m_Bytes += bytes;
    m_Pending.emplace_back(bytes, std::move(work));
    lock.unlock();
    m_HasWork.notify_one();
  }

  // Waits until every queued upload has finished, successfully or not.
  void Drain() {
    std::unique_lock<std::mutex> lock(m_Mutex);
    m_Idle.wait(lock, [&]() { return m_Pending.empty() && m_Running == 0; });
  }

 private:
  static uint32_t EnvOr(const char* name, uint32_t fallback, uint32_t min, uint32_t max) {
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

  void Run() {
    for (;;) {
      std::pair<uint64_t, std::function<void()>> item;
      {
        std::unique_lock<std::mutex> lock(m_Mutex);
        m_HasWork.wait(lock, [&]() { return m_Stopping || !m_Pending.empty(); });
        if (m_Pending.empty()) {
          return;  // stopping, and nothing left to do
        }
        item = std::move(m_Pending.front());
        m_Pending.pop_front();
        ++m_Running;
      }

      // The work records its own failures (see the adapters); an exception
      // escaping it would end this thread and hang Drain, so none may.
      item.second();

      {
        std::unique_lock<std::mutex> lock(m_Mutex);
        --m_Running;
        m_Bytes -= item.first;
        if (m_Pending.empty() && m_Running == 0) {
          m_Idle.notify_all();
        }
      }
      m_HasRoom.notify_all();
    }
  }

  const uint64_t m_MaxBytes;
  std::mutex m_Mutex;
  std::condition_variable m_HasWork;
  std::condition_variable m_HasRoom;
  std::condition_variable m_Idle;
  std::deque<std::pair<uint64_t, std::function<void()>>> m_Pending;
  uint64_t m_Bytes = 0;
  uint32_t m_Running = 0;
  bool m_Stopping = false;
  std::vector<std::thread> m_Threads;
};
