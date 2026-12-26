// code_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Reads the delivery's row without a lock.
#include <cstdio>
#include <random>

#include "katta.h"
using namespace katta;

Sql db("code_db");
// Why 5: the limit of the problem.
constexpr int MAX_TRIES = 5;
// Why 12 bytes: an id that nobody hits by chance.
constexpr int ID_BYTES = 12;

// Why structs: the bodies are declared here; the front door has already checked their types.
struct Order {
  std::string order_id;
  static auto fields() { return std::tuple(field("order_id", &Order::order_id)); }
};

struct Attempt {
  std::string code;
  static auto fields() { return std::tuple(field("code", &Attempt::code)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Four digits. Why random_device: a code from a plain random generator could be guessed from earlier codes.
std::string new_code() {
  std::random_device device;
  char text[5];
  std::snprintf(text, sizeof text, "%04d", std::uniform_int_distribution<int>(0, 9999)(device));
  return text;
}

// What one try gets: the status, and the error if it was not right.
struct Outcome {
  int status;
  const char* error = nullptr;
};

// Why one transaction: nobody else changes the row between the read and the write.
Outcome check(const std::string& delivery_id, const std::string& code) {
  auto tx = db.begin();
  // The flaw: no lock, so tries made at once all see the same count and all get in.
  auto row = tx.query_one("SELECT code, tries, delivered FROM deliveries WHERE delivery_id = $1",
                          delivery_id);
  if (!row) return {404, "not_found"};
  bool right = code == row->get<std::string>("code");
  // Why delivered first: a repeat of the right code stays fine, and a closed delivery counts nothing.
  if (row->get<bool>("delivered")) return right ? Outcome{200} : Outcome{403, "wrong_code"};
  if (row->get<int>("tries") >= MAX_TRIES) return {423, "blocked"};
  if (right) {
    tx.exec("UPDATE deliveries SET delivered = TRUE WHERE delivery_id = $1", delivery_id);
    tx.commit();
    return {200};
  }
  tx.exec("UPDATE deliveries SET tries = tries + 1 WHERE delivery_id = $1", delivery_id);
  tx.commit();
  return {403, "wrong_code"};
}

void setup(Router& app) {
  // Why: a new delivery with its code; 201.
  app.post("/deliveries", 201, [](Order body) -> Json {
    std::string delivery_id = random_id(ID_BYTES), code = new_code();
    try {
      db.exec("INSERT INTO deliveries (delivery_id, order_id, code) VALUES ($1, $2, $3)",
              delivery_id, body.order_id, code);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"delivery_id", delivery_id}, {"code", code}};
  });

  // Why fail outside the transaction: the counted try is committed before the request ends with an error.
  app.post("/deliveries/{delivery_id}/confirm", [](std::string delivery_id, Attempt body) -> Json {
    Outcome outcome{};
    try {
      outcome = check(delivery_id, body.code);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (outcome.error) fail(outcome.status, outcome.error);
    return {{"delivered", true}};
  });
}
