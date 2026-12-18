#pragma once

#include <atomic>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <vector>

#include "HybridF10RtcPeerSpec.hpp"
#include "f10_rtc.h"

namespace margelo::nitro::f10rtc {

// The events a peer's thread queued for JS, shared by the HybridObject and the Rust callback.
class PeerEvents {
public:
  // Inbound messages are not paced, so the queue is bounded: past either limit the peer fails
  // with "receive-overflow" and is closed. 64 full-size messages, a few image's worth.
  static constexpr size_t kMaxQueuedBytes = 64 * F10_MAX_MESSAGE;
  static constexpr size_t kMaxQueuedEvents = 8192;

  explicit PeerEvents(std::function<void()>&& onReady) : _onReady(std::move(onReady)) {}

  // On the peer's thread.
  static void onEvent(void* ctx, const F10Event* event);
  // On the JS thread.
  std::vector<F10RtcEvent> take();
  // On the JS thread once JS let go of the peer: the callback (a jsi::Function) is destroyed
  // here rather than on the peer's thread when the last reference goes with CLOSED.
  void dropCallback();

  std::atomic<uint64_t> handle{0};

private:
  void deliver(const F10Event& event);

  std::mutex _mutex;
  std::vector<F10RtcEvent> _queue;
  size_t _queuedBytes = 0;
  bool _notified = false;
  bool _overflowed = false;
  std::function<void()> _onReady;
};

class HybridF10RtcPeer : public HybridF10RtcPeerSpec {
public:
  static std::shared_ptr<HybridF10RtcPeer> create(const std::optional<std::string>& stunUrl,
                                                  std::function<void()> onEventsReady);

  HybridF10RtcPeer(uint64_t handle, std::shared_ptr<PeerEvents> events)
      : HybridObject(TAG), _handle(handle), _events(std::move(events)) {}
  ~HybridF10RtcPeer() override;

  void startGathering() override;
  std::shared_ptr<Promise<std::string>> finishOffer() override;
  void acceptAnswer(const std::string& sdp) override;
  void openChannel(double channel) override;
  void sendText(double channel, const std::string& text) override;
  void sendBinary(double channel, const std::shared_ptr<ArrayBuffer>& data, double offset, double length) override;
  double bufferedAmount(double channel) override;
  void setBufferedAmountLowThreshold(double channel, double bytes) override;
  std::shared_ptr<Promise<std::optional<F10RtcPath>>> selectedPath() override;
  std::vector<F10RtcEvent> takeEvents() override;
  void close() override;
  void dispose() override;

private:
  uint64_t handle(const char* operation) const;
  void release();

  std::atomic<uint64_t> _handle;
  std::shared_ptr<PeerEvents> _events;
};

} // namespace margelo::nitro::f10rtc
