#include "HybridF10RtcPeer.hpp"

#include <cstring>
#include <system_error>
#include <thread>

#include "F10RtcSupport.hpp"

namespace margelo::nitro::f10rtc {

namespace {

  std::optional<F10RtcFailure> failureOf(uint8_t reason) {
    switch (reason) {
      case F10_FAIL_ICE:
        return F10RtcFailure::ICE;
      case F10_FAIL_DTLS:
        return F10RtcFailure::DTLS;
      case F10_FAIL_SCTP:
        return F10RtcFailure::SCTP;
      case F10_FAIL_REMOTE_CLOSED:
        return F10RtcFailure::REMOTE_CLOSED;
      case F10_FAIL_PANIC:
        return F10RtcFailure::PANIC;
      case F10_FAIL_ANSWER:
        return F10RtcFailure::ANSWER;
      case F10_FAIL_OVERFLOW:
        return F10RtcFailure::SEND_OVERFLOW;
      default:
        return F10RtcFailure::INTERNAL;
    }
  }

  std::optional<F10RtcEventKind> kindOf(uint8_t kind) {
    switch (kind) {
      case F10_EVENT_GATHER:
        return F10RtcEventKind::GATHER;
      case F10_EVENT_CHANNEL_OPEN:
        return F10RtcEventKind::OPEN;
      case F10_EVENT_MESSAGE:
        return F10RtcEventKind::MESSAGE;
      case F10_EVENT_BUFFERED_LOW:
        return F10RtcEventKind::BUFFEREDLOW;
      case F10_EVENT_CHANNEL_CLOSED:
        return F10RtcEventKind::CHANNELCLOSED;
      case F10_EVENT_FAILED:
        return F10RtcEventKind::FAILED;
      case F10_EVENT_CLOSED:
        return F10RtcEventKind::CLOSED;
      default:
        return std::nullopt;
    }
  }

  F10RtcCandidateType candidateOf(uint8_t kind) {
    switch (kind) {
      case F10_CANDIDATE_SRFLX:
        return F10RtcCandidateType::SRFLX;
      case F10_CANDIDATE_PRFLX:
        return F10RtcCandidateType::PRFLX;
      case F10_CANDIDATE_RELAY:
        return F10RtcCandidateType::RELAY;
      default:
        return F10RtcCandidateType::HOST;
    }
  }

  F10RtcPathEnd endOf(const F10PathEnd& end) {
    return F10RtcPathEnd(candidateOf(end.kind), std::string(end.ip, strnlen(end.ip, sizeof(end.ip))),
                         static_cast<double>(end.port));
  }

  std::exception_ptr errorOf(const char* operation, int32_t code) {
    try {
      throwCode(operation, code);
    } catch (...) {
      return std::current_exception();
    }
  }

  void onSdp(void* ctx, int32_t status, const char* sdp, size_t len) {
    std::unique_ptr<std::shared_ptr<Promise<std::string>>> promise(
        static_cast<std::shared_ptr<Promise<std::string>>*>(ctx));
    try {
      if (status == F10_OK) {
        (*promise)->resolve(std::string(sdp, len));
      } else {
        (*promise)->reject(errorOf("finishOffer", status));
      }
    } catch (...) {
      // Nothing may unwind into Rust.
    }
  }

  void onPath(void* ctx, int32_t status, const F10Path* path) {
    std::unique_ptr<std::shared_ptr<Promise<std::optional<F10RtcPath>>>> promise(
        static_cast<std::shared_ptr<Promise<std::optional<F10RtcPath>>>*>(ctx));
    try {
      if (status != F10_OK) {
        (*promise)->reject(errorOf("selectedPath", status));
      } else if (path == nullptr) {
        (*promise)->resolve(std::nullopt);
      } else {
        (*promise)->resolve(F10RtcPath(endOf(path->local), endOf(path->remote)));
      }
    } catch (...) {
      // Nothing may unwind into Rust.
    }
  }

} // namespace

void PeerEvents::onEvent(void* ctx, const F10Event* event) {
  auto* box = static_cast<std::shared_ptr<PeerEvents>*>(ctx);
  try {
    (*box)->deliver(*event);
  } catch (...) {
    // Out of memory copying a message: nothing may unwind into Rust, so the event is lost.
  }
  // Rust never calls again after CLOSED: drop its reference.
  if (event->kind == F10_EVENT_CLOSED) delete box;
}

void PeerEvents::deliver(const F10Event& raw) {
  auto kind = kindOf(raw.kind);
  if (!kind) return;
  F10RtcEvent event(*kind, raw.chan, (raw.flags & F10_FLAG_SRFLX) != 0, (raw.flags & F10_FLAG_COMPLETE) != 0,
                    std::nullopt, std::nullopt, std::nullopt);
  size_t bytes = 0;
  if (*kind == F10RtcEventKind::FAILED) event.failure = failureOf(raw.reason);
  if (*kind == F10RtcEventKind::MESSAGE) {
    bytes = raw.len;
    if (raw.flags & F10_FLAG_BINARY) {
      // The one copy on receive: Rust's buffer is valid only during this call.
      auto data = ArrayBuffer::allocate(raw.len);
      if (raw.len > 0) std::memcpy(data->data(), raw.data, raw.len);
      event.data = data;
    } else {
      event.text = std::string(reinterpret_cast<const char*>(raw.data), raw.len);
    }
  }
  // Peer-wide endings always get through, so JS learns how the peer ended.
  bool ending = *kind == F10RtcEventKind::CHANNELCLOSED || *kind == F10RtcEventKind::FAILED ||
                *kind == F10RtcEventKind::CLOSED;
  bool notify = false;
  bool overflowNow = false;
  {
    std::lock_guard lock(_mutex);
    if (_overflowed && !ending) return;
    if (!ending && (_queuedBytes + bytes > kMaxQueuedBytes || _queue.size() >= kMaxQueuedEvents)) {
      _overflowed = true;
      overflowNow = true;
      _queue.emplace_back(F10RtcEventKind::FAILED, 0, false, false, F10RtcFailure::RECEIVE_OVERFLOW,
                          std::nullopt, std::nullopt);
    } else {
      _queuedBytes += bytes;
      _queue.push_back(std::move(event));
    }
    if (!_notified) {
      _notified = true;
      notify = true;
    }
    // Called under the lock so dropCallback can't destroy it meanwhile; it only posts to JS.
    if (notify && _onReady) {
      try {
        _onReady();
      } catch (...) {
        // The JS runtime is gone (reload); nobody is left to drain.
      }
    }
  }
  // f10_peer_close only queues a command, so it is safe on the peer's own thread.
  if (overflowNow) f10_peer_close(handle.load());
}

std::vector<F10RtcEvent> PeerEvents::take() {
  std::lock_guard lock(_mutex);
  std::vector<F10RtcEvent> events;
  events.swap(_queue);
  _queuedBytes = 0;
  _notified = false;
  return events;
}

void PeerEvents::dropCallback() {
  std::function<void()> onReady;
  std::lock_guard lock(_mutex);
  onReady.swap(_onReady);
}

std::shared_ptr<HybridF10RtcPeer> HybridF10RtcPeer::create(const std::optional<std::string>& stunUrl,
                                                           std::function<void()> onEventsReady) {
  auto events = std::make_shared<PeerEvents>(std::move(onEventsReady));
  // Rust's reference: freed after CLOSED, or here when the peer never started.
  auto* box = new std::shared_ptr<PeerEvents>(events);
  uint64_t handle = 0;
  int32_t code = f10_peer_new(stunUrl ? stunUrl->c_str() : nullptr, &PeerEvents::onEvent, box, &handle);
  if (code != F10_OK) {
    delete box;
    throwCode("createPeer", code);
  }
  events->handle.store(handle);
  return std::make_shared<HybridF10RtcPeer>(handle, events);
}

HybridF10RtcPeer::~HybridF10RtcPeer() {
  release();
}

void HybridF10RtcPeer::dispose() {
  release();
}

void HybridF10RtcPeer::release() {
  uint64_t handle = _handle.exchange(0);
  if (handle == 0) return;
  _events->dropCallback();
  // f10_peer_free joins the peer's thread: never on the JS thread.
  try {
    std::thread([handle] { f10_peer_free(handle); }).detach();
  } catch (const std::system_error&) {
    // No thread to spare: close the peer and leak its handle rather than terminate.
    f10_peer_close(handle);
  }
}

uint64_t HybridF10RtcPeer::handle(const char* operation) const {
  uint64_t handle = _handle.load();
  if (handle == 0) throwCode(operation, F10_ERR_NO_PEER);
  return handle;
}

void HybridF10RtcPeer::startGathering() {
  check("startGathering", f10_peer_start_gathering(handle("startGathering")));
}

std::shared_ptr<Promise<std::string>> HybridF10RtcPeer::finishOffer() {
  uint64_t peer = handle("finishOffer");
  auto promise = Promise<std::string>::create();
  auto* box = new std::shared_ptr<Promise<std::string>>(promise);
  int32_t code = f10_peer_finish_offer(peer, &onSdp, box);
  if (code != F10_OK) {
    delete box;
    throwCode("finishOffer", code);
  }
  return promise;
}

void HybridF10RtcPeer::acceptAnswer(const std::string& sdp) {
  check("acceptAnswer", f10_peer_accept_answer(handle("acceptAnswer"), sdp.data(), sdp.size()));
}

void HybridF10RtcPeer::openChannel(double channel) {
  check("openChannel", f10_peer_open_channel(handle("openChannel"), channelOf("openChannel", channel)));
}

void HybridF10RtcPeer::sendText(double channel, const std::string& text) {
  check("sendText", f10_peer_send(handle("sendText"), channelOf("sendText", channel), 0,
                                  reinterpret_cast<const uint8_t*>(text.data()), text.size()));
}

void HybridF10RtcPeer::sendBinary(double channel, const std::shared_ptr<ArrayBuffer>& data, double offset,
                                  double length) {
  // Only the view is sent, and Rust copies it before returning (JS memory is JS-thread only).
  const uint8_t* view = viewOf("sendBinary", data, offset, length);
  check("sendBinary", f10_peer_send(handle("sendBinary"), channelOf("sendBinary", channel), 1, view,
                                    static_cast<size_t>(length)));
}

double HybridF10RtcPeer::bufferedAmount(double channel) {
  return static_cast<double>(f10_peer_buffered(handle("bufferedAmount"), channelOf("bufferedAmount", channel)));
}

void HybridF10RtcPeer::setBufferedAmountLowThreshold(double channel, double bytes) {
  check("setBufferedAmountLowThreshold",
        f10_peer_set_low_threshold(handle("setBufferedAmountLowThreshold"),
                                   channelOf("setBufferedAmountLowThreshold", channel),
                                   wholeNumber("setBufferedAmountLowThreshold", bytes)));
}

std::shared_ptr<Promise<std::optional<F10RtcPath>>> HybridF10RtcPeer::selectedPath() {
  uint64_t peer = handle("selectedPath");
  auto promise = Promise<std::optional<F10RtcPath>>::create();
  auto* box = new std::shared_ptr<Promise<std::optional<F10RtcPath>>>(promise);
  int32_t code = f10_peer_selected_path(peer, &onPath, box);
  if (code != F10_OK) {
    delete box;
    throwCode("selectedPath", code);
  }
  return promise;
}

std::vector<F10RtcEvent> HybridF10RtcPeer::takeEvents() {
  return _events->take();
}

void HybridF10RtcPeer::close() {
  uint64_t handle = _handle.load();
  if (handle != 0) f10_peer_close(handle);
}

} // namespace margelo::nitro::f10rtc
