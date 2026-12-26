// place_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Compares the times first and writes later.
#include "katta.h"
using namespace katta;

Sql db("place_db");
// Why 120 s: a place counts for 2 minutes after it came in.
constexpr long long FRESH_S = 120;

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// What a driver's phone sends.
struct Sent {
  Json lat;
  Json lng;
  Json sent_at;
};

// Why: a number in the range, both ends counting.
bool within(const Json& value, double limit) {
  return value.is_number() && value.get<double>() >= -limit && value.get<double>() <= limit;
}

// The checked message. Why both ranges in one test: they have one error.
Sent place_of(const Json& body) {
  Sent sent{body.value("lat", Json()), body.value("lng", Json()), body.value("sent_at", Json())};
  if (!(within(sent.lat, 90) && within(sent.lng, 180))) fail(400, "invalid_place");
  return sent;
}

void setup(Router& app) {
  // Why the condition inside the write: two messages at once cannot both pass a check made before.
  app.put("/drivers/{driver_id}/location", [](std::string driver_id, Json body) -> Json {
    Sent sent = place_of(body);
    long long now = now_ms();
    try {
      // The flaw: the check is a step of its own, so an older message can pass it and then overwrite a newer one.
      auto saved = db.query_one("SELECT sent_at, came_ms FROM places WHERE driver_id = $1", driver_id);
      if (saved && saved->get<long long>("sent_at") >= sent.sent_at.get<long long>() &&
          saved->get<long long>("came_ms") > now - FRESH_S * 1000)
        return {{"saved", true}};
      db.exec("INSERT INTO places (driver_id, lat, lng, sent_at, came_ms) VALUES ($1, $2, $3, $4, $5) "
              "ON CONFLICT (driver_id) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, "
              "sent_at = EXCLUDED.sent_at, came_ms = EXCLUDED.came_ms",
              driver_id, sent.lat, sent.lng, sent.sent_at, now);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"saved", true}};
  });

  // Why the age is checked here: nothing has to remove old rows.
  app.get("/drivers/{driver_id}/location", [](std::string driver_id) -> Json {
    long long oldest = now_ms() - FRESH_S * 1000;
    try {
      auto row = db.query_one("SELECT lat, lng, sent_at FROM places WHERE driver_id = $1 AND came_ms > $2",
                              driver_id, oldest);
      if (!row) fail(404, "not_found");
      return {{"lat", (*row)["lat"]}, {"lng", (*row)["lng"]}, {"sent_at", (*row)["sent_at"]}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
