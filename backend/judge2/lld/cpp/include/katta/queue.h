// Queue: a message queue of the drawing, and Message: what a worker is given, from a queue or an event stream.
//
//   Queue jobs("payout_jobs");
//   jobs.send({{"day", day}});                       // in a server
//
//   void on_message(const Message& msg) { ... }      // in a worker file: returning ends the message, throwing brings it back
#pragma once

#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "client.h"
#include "errors.h"

namespace katta {

struct Message {
  std::string id;
  std::string body;
  int receive_count = 1;  // how many times it has been handed out, this time included
  std::string receipt;    // what remove() and hide() need
  std::string key;        // only from an event stream: the record's key
  // The body as JSON.
  Json json() const { return Json::parse(body); }
};

struct SendOptions {
  std::optional<int> delay_seconds = std::nullopt;
  std::string group = "";         // FIFO queues: messages of one group keep their order
  std::string deduplication = ""; // FIFO queues: two messages with one id are one
};

struct ReceiveOptions {
  int max = 1;           // 1 to 10
  int wait_seconds = 0;  // how long to wait for the first one
  std::optional<int> visibility_seconds = std::nullopt;
};

class Queue : public Client {
 public:
  explicit Queue(std::string queue, Where at = Where::current()) : Client("queue", std::move(queue), at) {}

  // The new message's id. Why text goes as it is and anything else as JSON: a body is always text.
  std::string send(const Json& body, SendOptions options = {}, Where at = Where::current()) const;
  std::vector<Message> receive(ReceiveOptions options = {}, Where at = Where::current()) const;
  // Ends a message that receive() gave.
  void remove(const Message& message, Where at = Where::current()) const;
  // Hides it for so many seconds from now; 0 gives it back at once.
  void hide(const Message& message, int seconds, Where at = Where::current()) const;
};

}  // namespace katta

// The reader's own, in a worker's file.
void on_message(const katta::Message& msg);
