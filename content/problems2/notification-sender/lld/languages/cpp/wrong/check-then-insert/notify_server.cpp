// notify_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): the key is looked up and then written, so two sends at once make two notifications.
#include "katta.h"
using namespace katta;

Stream sends("sends");
Kv notes("notes");
Kv keys("keys");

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

void setup(Router& app) {
  // Why 202: accepted, the push goes out later. A caller asks for one push to one user; 202 or 400.
  app.post("/notifications", 202, [](Send body) -> Json {
    // Why before anything is kept: a refused send must not be delivered and must not use up its key.
    if (body.user_id.empty() || body.body.empty() || body.idempotency_key.empty()) {
      fail(400, "invalid_notification");
    }
    std::string note_id;
    try {
      // The flaw: two sends can both find nothing and both write.
      auto seen = keys.get({{"id", body.idempotency_key}}, {.consistent = true});
      if (seen) return {{"id", seen->at("note")}, {"status", "queued"}};
      note_id = random_id();
      // Why before the answer: it goes out only after the stream has the send, so an accepted send is never lost.
      sends.send(note_id, {{"id", note_id}, {"user_id", body.user_id}, {"body", body.body}});
      keys.put({{"id", body.idempotency_key}, {"note", note_id}});
    } catch (const StreamError&) {
      fail(503, "unavailable");
    } catch (const KvError&) {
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
