// Stream: a topic of an event stream of the drawing (Kafka). A worker reads it: on_message() gets one record at a time.
//
//   Stream sends("sends");
//   sends.send(note_id, {{"id", note_id}, {"body", text}});
#pragma once

#include <string>
#include <utility>

#include "client.h"
#include "errors.h"

namespace katta {

// Where a record was put.
struct Record {
  int partition = 0;
  long long offset = 0;
};

class Stream : public Client {
 public:
  explicit Stream(std::string topic, Where at = Where::current()) : Client("stream", std::move(topic), at) {}

  // Returns when the stream has the record. Records with one key keep their order.
  Record send(const std::string& key, const Json& value, Where at = Where::current()) const;
};

}  // namespace katta
