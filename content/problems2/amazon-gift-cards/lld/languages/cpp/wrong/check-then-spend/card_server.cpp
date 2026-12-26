// card_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Looks for the order first and spends later.
#include "katta.h"
using namespace katta;

Sql db("card_db");
// Why 16 bytes: a code is money, so nobody may guess one.
constexpr int CODE_BYTES = 16;

// Why structs: the bodies are declared here; the front door has already checked their types.
struct Card {
  int cents;
  static auto fields() { return std::tuple(field("cents", &Card::cents)); }
};

struct Spend {
  std::string order_id;
  int cents;
  static auto fields() { return std::tuple(field("order_id", &Spend::order_id), field("cents", &Spend::cents)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The money left after this order. Why one transaction: the lock holds until the spending is written.
int take(const std::string& card_code, const std::string& order_id, int cents) {
  // The flaw: the order is looked for before the lock, so two sends of one order both find nothing and both spend.
  auto done = db.query_one("SELECT left_after FROM spendings WHERE card_code = $1 AND order_id = $2",
                           card_code, order_id);
  if (done) return done->get<int>("left_after");
  auto tx = db.begin();
  auto card = tx.query_one("SELECT left_cents FROM cards WHERE card_code = $1 FOR UPDATE", card_code);
  if (!card) fail(404, "not_found");
  int before = card->get<int>("left_cents");
  if (cents > before) fail(409, "not_enough");
  int left = before - cents;
  tx.exec("UPDATE cards SET left_cents = $1 WHERE card_code = $2", left, card_code);
  tx.exec("INSERT INTO spendings (card_code, order_id, cents, left_after) VALUES ($1, $2, $3, $4) "
          "ON CONFLICT (card_code, order_id) DO NOTHING",
          card_code, order_id, cents, left);
  tx.commit();
  return left;
}

void setup(Router& app) {
  // Why the amount first: a refused sale must leave nothing behind.
  app.post("/cards", 201, [](Card body) -> Json {
    if (body.cents < 500 || body.cents > 50000) fail(400, "invalid_amount");
    std::string code = random_id(CODE_BYTES);
    try {
      db.exec("INSERT INTO cards (card_code, cents, left_cents) VALUES ($1, $2, $3)", code, body.cents, body.cents);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"card_code", code}, {"cents", body.cents}};
  });

  // Why 503: a database that cannot be reached says nothing about the card.
  app.post("/cards/{card_code}/spend", 201, [](std::string card_code, Spend body) -> Json {
    try {
      return {{"left", take(card_code, body.order_id, body.cents)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why one row: the money left is kept on the card.
  app.get("/cards/{card_code}", [](std::string card_code) -> Json {
    try {
      auto card = db.query_one("SELECT left_cents FROM cards WHERE card_code = $1", card_code);
      if (!card) fail(404, "not_found");
      return {{"left", card->get<int>("left_cents")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
