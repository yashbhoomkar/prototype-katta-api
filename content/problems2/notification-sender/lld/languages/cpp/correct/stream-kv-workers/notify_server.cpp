// notify_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): the id is a hash of the idempotency key, so a send is only put on the stream and a repeated send
// gets the same id with no lookup.
#include "katta.h"
using namespace katta;

Stream sends("sends");
Kv notes("notes");

// Why a struct: the body is declared with its fields; the front door has already checked their types.
struct Send {
  std::string user_id;
  std::string body;
  std::string idempotency_key;
  static auto fields() {
    return std::tuple(field("user_id", &Send::user_id), field("body", &Send::body),
                      field("idempotency_key", &Send::idempotency_key));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why a hash of the key: every copy makes the same id for it, and any text becomes safe in a path.
std::string id_of(const std::string& key) { return sha256(key).substr(0, 32); }

void setup(Router& app) {
  // Why 202: accepted, the push goes out later. A caller asks for one push to one user; 202 or 400.
  app.post("/notifications", 202, [](Send body) -> Json {
    // Why before anything is kept: a refused send must not be delivered and must not use up its key.
    if (body.user_id.empty() || body.body.empty() || body.idempotency_key.empty()) {
      fail(400, "invalid_notification");
    }
    auto note_id = id_of(body.idempotency_key);
    try {
      // Why before the answer: it goes out only after the stream has the send, so an accepted send is never lost.
      sends.send(note_id, {{"id", note_id}, {"user_id", body.user_id}, {"body", body.body}});
    } catch (const StreamError&) {
      fail(503, "unavailable");
    }
    return {{"id", note_id}, {"status", "queued"}};
  });

  // Why: a caller asks whether a notification went out; one that has no result yet reads queued.
  app.get("/notifications/{id}", [](std::string id) -> Json {
    try {
      auto item = notes.get({{"id", id}}, {.consistent = true});
      return {{"id", id}, {"status", item ? item->at("status") : Json("queued")}};
    } catch (const KvError&) {
      fail(503, "unavailable");
    }
  });
}
