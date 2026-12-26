// quote_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; a use locks the row of the quote, then looks and writes.
#include "katta.h"
using namespace katta;

Sql db("quote_db");
// Why: how long a price is promised, and the highest fee, both from the problem.
constexpr long long LASTS_S = 300;
constexpr int MAX_FEE = 5000;

// Why structs: the bodies are declared here; the front door has already checked their types.
struct Fee {
  int cents;
  static auto fields() { return std::tuple(field("cents", &Fee::cents)); }
};

struct Ask {
  std::string area_id;
  long long ride_cents;
  static auto fields() { return std::tuple(field("area_id", &Ask::area_id), field("ride_cents", &Ask::ride_cents)); }
};

struct Use {
  std::string ride_id;
  static auto fields() { return std::tuple(field("ride_id", &Use::ride_id)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

void setup(Router& app) {
  // Why: the fee of the next quotes; 200 or 400.
  app.put("/areas/{area_id}/fee", [](std::string area_id, Fee body) -> Json {
    if (body.cents < 0 || body.cents > MAX_FEE) fail(400, "invalid_fee");
    try {
      db.exec("INSERT INTO fees (area_id, cents) VALUES ($1, $2) "
              "ON CONFLICT (area_id) DO UPDATE SET cents = EXCLUDED.cents", area_id, body.cents);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"cents", body.cents}};
  });

  // Why: the price is worked out once and saved, so it stays when the fee changes; 201 or 404.
  app.post("/quotes", 201, [](Ask body) -> Json {
    // Why 12 random bytes: nobody should guess another rider's quote.
    std::string quote_id = random_id(12);
    // Why rounded up: the quote lasts at least 300 seconds.
    long long ends = (now_ms() + 999) / 1000 + LASTS_S, total = 0;
    try {
      auto row = db.query_one("SELECT cents FROM fees WHERE area_id = $1", body.area_id);
      if (!row) fail(404, "area_not_found");
      total = row->get<long long>("cents") + body.ride_cents;
      db.exec("INSERT INTO quotes (quote_id, total_cents, expires_at) VALUES ($1, $2, $3)", quote_id, total, ends);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"quote_id", quote_id}, {"total_cents", total}, {"expires_at", ends}};
  });

  // Why: one ride takes the quote; 200, 404, 409 or 410.
  app.post("/quotes/{quote_id}/use", [](std::string quote_id, Use body) -> Json {
    try {
      auto tx = db.begin();
      // Why FOR UPDATE: a second ride waits here and then sees who has the quote.
      auto row = tx.query_one("SELECT total_cents, expires_at, ride_id FROM quotes WHERE quote_id = $1 FOR UPDATE",
                              quote_id);
      if (!row) fail(404, "not_found");
      auto ride = row->get<std::optional<std::string>>("ride_id");
      if (!ride) {
        if (now_ms() >= row->get<long long>("expires_at") * 1000) fail(410, "expired");
        tx.exec("UPDATE quotes SET ride_id = $1 WHERE quote_id = $2", body.ride_id, quote_id);
      } else if (*ride != body.ride_id) {
        fail(409, "already_used");
      }
      tx.commit();
      return {{"total_cents", row->get<long long>("total_cents")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
