// send_worker.cpp -- the worker that pushes each accepted send and records the result. Copies are set on the canvas.
// Sample (correct): a record handed out again finds the result and pushes nothing; one that stopped before the result
// was written is pushed again with the same Idempotency-Key, so the push service sends it once.
#include "katta.h"
using namespace katta;

Kv notes("notes");
Http push("push_service", {.timeout_ms = 3000});
// Why 3: a time out or a refusal is often gone on the next try; after that the send is recorded as failed.
constexpr int TRIES = 3;

// Why the id as Idempotency-Key: a try whose answer was lost may have reached the phone already.
std::string deliver(const Json& note) {
  for (int attempt = 0; attempt < TRIES; ++attempt) {
    try {
      auto answer = push.post("/pushes", {{"user_id", note.at("user_id")}, {"body", note.at("body")}},
                              {.headers = {{"Idempotency-Key", note.at("id").get<std::string>()}}});
      if (answer.ok()) return "sent";
    } catch (const HttpUnavailable&) {
      continue;  // Why: a time out or a broken connection is tried again
    }
  }
  return "failed";
}

// Why written only if new: the first result stays, however often the record is handled.
void record(const Json& note_id, const std::string& status) {
  try {
    notes.put({{"id", note_id}, {"status", status}}, {.condition = "attribute_not_exists(id)"});
  } catch (const ConditionFailed&) {
    // Why nothing: a result is already there
  }
}

// Why the lookup first: the stream may hand a record out twice. A failed store call throws, so it comes back.
void on_message(const Message& msg) {
  auto note = msg.json();
  if (notes.get({{"id", note.at("id")}}, {.consistent = true})) return;
  record(note.at("id"), deliver(note));
}
