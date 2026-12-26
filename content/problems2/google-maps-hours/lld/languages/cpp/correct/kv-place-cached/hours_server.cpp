// hours_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): a key-value table and a cache; a place is one partition, read whole and kept in the cache.
// Why only HTTP here: routes, bodies and status codes; the rules of the hours and the stores are in hours.h.
#include "hours.h"
#include "katta.h"
using namespace katta;

// Why made here: one client for each copy of the server, handed to the only struct that uses them.
PlaceStore store{Kv("places"), Redis("hours_cache")};

// Why a struct: the body is declared with its field; the front door has already checked that it is a list.
struct Week {
  std::vector<Json> week;
  static auto fields() { return std::tuple(field("week", &Week::week)); }
};

// Why structs: the query values of the two requests.
struct Closed {
  std::string day;
  static auto fields() { return std::tuple(field("day", &Closed::day)); }
};

struct Moment {
  std::string date;
  long long minute;
  static auto fields() { return std::tuple(field("date", &Moment::date), field("minute", &Moment::minute)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The date, or nothing. Why the form is checked too: other spellings are not the described one.
std::optional<std::chrono::sys_days> as_date(const std::string& text) {
  if (text.size() != 10 || text[4] != '-' || text[7] != '-') return std::nullopt;
  for (std::size_t i : {0, 1, 2, 3, 5, 6, 8, 9}) {
    if (text[i] < '0' || text[i] > '9') return std::nullopt;
  }
  int year = std::stoi(text.substr(0, 4));
  std::chrono::year_month_day date{std::chrono::year(year), std::chrono::month(std::stoi(text.substr(5, 2))),
                                   std::chrono::day(std::stoi(text.substr(8, 2)))};
  if (year < 1 || !date.ok()) return std::nullopt;
  return std::chrono::sys_days(date);
}

void setup(Router& app) {
  // Why: replaces the whole week; 200 or 400.
  app.put("/places/{place_id}/hours", [](std::string place_id, Week body) -> Json {
    if (!Place::week_ok(body.week)) fail(400, "invalid_hours");
    try {
      store.save_week(place_id, body.week);
    } catch (const KvError&) {
      fail(503, "unavailable");
    }
    return {{"saved", true}};
  });

  // Why: closes one date; saying it again changes nothing.
  app.put("/places/{place_id}/closed-days", [](std::string place_id, Query<Closed> query) -> Json {
    if (!as_date(query->day)) fail(400, "invalid_day");
    try {
      store.close_day(place_id, query->day);
    } catch (const KvError&) {
      fail(503, "unavailable");
    }
    return {{"closed", true}};
  });

  // Why: open at this minute of this date, and until when.
  app.get("/places/{place_id}/open", [](std::string place_id, Query<Moment> query) -> Json {
    auto on = as_date(query->date);
    if (!on || query->minute < 0 || query->minute > 1439) fail(400, "invalid_time");
    try {
      return store.load(place_id).open_at(*on, static_cast<int>(query->minute));
    } catch (const KvError&) {
      fail(503, "unavailable");
    }
  });
}
