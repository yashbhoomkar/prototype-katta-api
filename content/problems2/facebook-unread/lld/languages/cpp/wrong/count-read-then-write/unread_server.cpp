// unread_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Reads the number, adds one and writes it back.
#include "katta.h"
using namespace katta;

Sql db("unread_db");

// Why a struct: the body is declared here; the front door has already checked its types.
struct Sent {
  std::string message_key;
  static auto fields() { return std::tuple(field("message_key", &Sent::message_key)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why 0 without a row: a person who never got a message has none.
// Why `run`: it is the database itself or an open transaction.
int number(const SqlRunner& run, const std::string& person_id) {
  auto row = run.query_one("SELECT unread FROM people WHERE person_id = $1", person_id);
  return row ? row->get<int>("unread") : 0;
}

void setup(Router& app) {
  // Why one transaction: the message and the number are saved together or not at all.
  app.post("/people/{person_id}/messages", 201, [](std::string person_id, Sent body) -> Json {
    try {
      auto tx = db.begin();
      auto fresh = tx.query_one("INSERT INTO messages (person_id, message_key, unread) VALUES ($1, $2, TRUE) "
                                "ON CONFLICT (person_id, message_key) DO NOTHING RETURNING message_key",
                                person_id, body.message_key);
      if (!fresh) return {{"unread", number(tx, person_id)}};
      // The flaw: the code adds to a number it read without a lock, so two messages at once can count as one.
      auto row = tx.query_one("INSERT INTO people (person_id, unread) VALUES ($1, $2) "
                              "ON CONFLICT (person_id) DO UPDATE SET unread = EXCLUDED.unread RETURNING unread",
                              person_id, number(tx, person_id) + 1);
      tx.commit();
      return {{"unread", row->get<int>("unread")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why one transaction: the message and the number change together, once.
  app.post("/people/{person_id}/read", [](std::string person_id, Sent body) -> Json {
    try {
      auto tx = db.begin();
      // Why one locked read first: a message that is being saved right now is either seen whole or not at all,
      // and of two reads at once the second waits and then sees that it is read.
      auto known = tx.query_one("SELECT unread FROM messages WHERE person_id = $1 AND message_key = $2 FOR UPDATE",
                                person_id, body.message_key);
      // Why only an unread one: reading a message twice must not count twice.
      if (known && known->get<bool>("unread")) {
        tx.exec("UPDATE messages SET unread = FALSE WHERE person_id = $1 AND message_key = $2",
                person_id, body.message_key);
        auto row = tx.query_one("UPDATE people SET unread = unread - 1 WHERE person_id = $1 RETURNING unread",
                                person_id);
        tx.commit();
        return {{"unread", row->get<int>("unread")}};
      }
      if (known) return {{"unread", number(tx, person_id)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    fail(404, "not_found");
  });

  // Why one row: the red number is asked for most, so it is stored.
  app.get("/people/{person_id}/unread", [](std::string person_id) -> Json {
    try {
      return {{"unread", number(db, person_id)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
