// apikey_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Counts refused uses for the bill.
#include "katta.h"
using namespace katta;

Sql db("apikey_db");

// Why structs: the bodies and the query are declared here; the front door has already checked their types.
struct NewKey {
  std::string partner;
  long long daily_limit;
  static auto fields() {
    return std::tuple(field("partner", &NewKey::partner), field("daily_limit", &NewKey::daily_limit));
  }
};

struct Use {
  std::string day;
  static auto fields() { return std::tuple(field("day", &Use::day)); }
};

struct Day {
  std::string day;
  static auto fields() { return std::tuple(field("day", &Day::day)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why 18 random bytes: a key is the only proof a caller has, so it must not be guessable.
std::string new_key() { return random_id(18); }

void setup(Router& app) {
  // Why: a new key with its limit; 201 or 400.
  app.post("/keys", 201, [](NewKey body) -> Json {
    if (body.daily_limit < 1) fail(400, "invalid_limit");
    std::string key = new_key();
    try {
      db.exec("INSERT INTO api_keys (api_key, partner, daily_limit, revoked) VALUES ($1, $2, $3, FALSE)",
              key, body.partner, body.daily_limit);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"key", key}};
  });

  // Why: counts one request, or refuses it; 200, 401 or 429.
  app.post("/keys/{key}/use", [](std::string key, Use body) -> Json {
    try {
      auto row = db.query_one("SELECT daily_limit, revoked FROM api_keys WHERE api_key = $1", key);
      if (!row || row->get<bool>("revoked")) fail(401, "unknown_key");
      long long limit = row->get<long long>("daily_limit");
      // Why one statement: the check of the limit and the count are one step, so two uses cannot both take the last.
      auto counted = db.query_one("INSERT INTO uses (api_key, day, used) VALUES ($1, $2, 1) "
                                  "ON CONFLICT (api_key, day) DO UPDATE SET used = uses.used + 1 "
                                  "RETURNING used", key, body.day);
      // The flaw: the use is counted first and refused after, so refused uses are billed too.
      if (counted->get<long long>("used") > limit) fail(429, "limit_reached");
      return {{"left", limit - counted->get<long long>("used")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why a mark and no delete: the usage of the key is still needed for the bill.
  app.del("/keys/{key}", [](std::string key) -> Json {
    try {
      if (db.exec("UPDATE api_keys SET revoked = TRUE WHERE api_key = $1", key) == 0) fail(404, "not_found");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"revoked", true}};
  });

  // Why: the number for the bill.
  app.get("/keys/{key}/days", [](std::string key, Query<Day> query) -> Json {
    try {
      // Why one statement: it tells an unknown key from a day without uses.
      auto row = db.query_one("SELECT u.used FROM api_keys k LEFT JOIN uses u ON u.api_key = k.api_key AND u.day = $1 "
                              "WHERE k.api_key = $2", query->day, key);
      if (!row) fail(404, "not_found");
      return {{"used", row->get<std::optional<long long>>("used").value_or(0)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
