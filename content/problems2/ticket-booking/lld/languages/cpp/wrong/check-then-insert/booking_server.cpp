// booking_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): the seat is checked and then written.
#include <charconv>

#include "katta.h"
using namespace katta;

Sql db("bookings_db");
Redis cache("seat_cache");
// Why 2 seconds: the oldest a seat map may be.
constexpr int MAP_SECONDS = 2;

// Why a struct: the body is declared with its fields; the front door has already checked their types.
struct BookBody {
  std::string seat_id;
  std::string fan_id;
  static auto fields() {
    return std::tuple(field("seat_id", &BookBody::seat_id), field("fan_id", &BookBody::fan_id));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why its own function: a database that cannot be reached gives 503, never a wrong answer.
template <class... Values> std::vector<Row> run(const char* statement, const Values&... values) {
  try {
    return db.query(statement, values...);
  } catch (const DbUnavailable&) {
    fail(503, "unavailable");
  }
}

// The row number behind a booking id, or nothing. Why exact: "b01" must not open the booking "b1".
std::optional<long long> number_of(const std::string& booking_id) {
  if (booking_id.size() < 2 || booking_id[0] != 'b' || (booking_id[1] == '0' && booking_id.size() > 2) ||
      booking_id.find_first_not_of("0123456789", 1) != std::string::npos) {
    return std::nullopt;
  }
  long long number = 0;
  auto end = booking_id.data() + booking_id.size();
  if (std::from_chars(booking_id.data() + 1, end, number).ec != std::errc()) return std::nullopt;
  return number;
}

// Why its own function: a cache that cannot be reached counts as a miss.
std::optional<Json> cached_map(const std::string& show_id) {
  try {
    auto kept = cache.get("map:" + show_id);
    if (!kept) return std::nullopt;
    return Json::parse(*kept);
  } catch (const RedisUnavailable&) {
    return std::nullopt;
  }
}

// Why: the cache only saves the next read, so a failure to fill it is not the fan's problem.
void keep_map(const std::string& show_id, const Json& booked) {
  try {
    cache.set("map:" + show_id, booked.dump(), {.ex = MAP_SECONDS});
  } catch (const RedisUnavailable&) {
    // Why nothing: the answer comes from the database anyway
  }
}

// Why ordered here: the map lists the seats by seat_id.
Json sold(const std::string& show_id) {
  Json out = Json::array();
  for (const auto& row : run("SELECT seat_id FROM bookings WHERE show_id = $1 ORDER BY seat_id", show_id)) {
    out.push_back(row["seat_id"]);
  }
  return out;
}

// The booking's number. The flaw: two requests can both see the seat free and both insert it.
long long sell(const std::string& show_id, const BookBody& body) {
  auto rows = run("SELECT fan_id, n FROM bookings WHERE show_id = $1 AND seat_id = $2", show_id, body.seat_id);
  if (!rows.empty()) {
    if (rows[0].get<std::string>("fan_id") != body.fan_id) fail(409, "seat_taken");
    return rows[0].get<long long>("n");
  }
  return run("INSERT INTO bookings (show_id, seat_id, fan_id) VALUES ($1, $2, $3) RETURNING n",
             show_id, body.seat_id, body.fan_id)[0].get<long long>("n");
}

void setup(Router& app) {
  // Why: fans see which seats of a show are sold.
  app.get("/shows/{show_id}/seats", [](std::string show_id) -> Json {
    auto booked = cached_map(show_id);
    if (!booked) {
      booked = sold(show_id);
      keep_map(show_id, *booked);
    }
    return {{"show_id", show_id}, {"booked", *booked}};
  });

  // Why: a fan takes a seat only if it is free; 200 or 409.
  app.post("/shows/{show_id}/bookings", [](std::string show_id, BookBody body) -> Json {
    auto number = sell(show_id, body);
    return {{"booking_id", "b" + std::to_string(number)}, {"show_id", show_id}, {"seat_id", body.seat_id},
            {"fan_id", body.fan_id}};
  });

  // Why: the id of a booking opens it; 200 or 404.
  app.get("/bookings/{booking_id}", [](std::string booking_id) -> Json {
    auto number = number_of(booking_id);
    std::vector<Row> rows;
    if (number) rows = run("SELECT show_id, seat_id, fan_id FROM bookings WHERE n = $1", *number);
    if (rows.empty()) fail(404, "not_found");
    return {{"booking_id", booking_id}, {"show_id", rows[0]["show_id"]}, {"seat_id", rows[0]["seat_id"]},
            {"fan_id", rows[0]["fan_id"]}};
  });
}
