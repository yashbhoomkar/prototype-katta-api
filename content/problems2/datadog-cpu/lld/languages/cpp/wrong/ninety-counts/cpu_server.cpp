// cpu_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Counts 90 as above 90.
#include "katta.h"
using namespace katta;

Sql db("cpu_db");
// Why: an hour and a day of the problem, in seconds.
constexpr long long HOUR_S = 3600;
constexpr long long DAY_S = 86400;
// Why 168: a week of hours; a range without an end could ask for every reading of a machine.
constexpr int MAX_HOURS = 168;
// Why: busy means this many readings in a row above this load.
constexpr int BUSY_ABOVE = 90;
constexpr std::size_t BUSY_COUNT = 3;

// Why structs: the body and the queries are declared here; the front door has already checked their types.
struct Reading {
  long long at;
  int percent;
  static auto fields() { return std::tuple(field("at", &Reading::at), field("percent", &Reading::percent)); }
};

struct Range {
  long long first;
  long long last;
  static auto fields() { return std::tuple(field("first", &Range::first), field("last", &Range::last)); }
};

struct Day {
  long long day;
  static auto fields() { return std::tuple(field("day", &Day::day)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Periods from rows in the order of at. Why one pass: the rows arrive sorted.
Json busy_periods(const std::vector<Row>& readings) {
  Json periods = Json::array();
  std::vector<long long> run;
  // Why: it ends a run, also one that reaches the end of the day.
  auto close = [&] {
    if (run.size() >= BUSY_COUNT) periods.push_back({{"from", run.front()}, {"to", run.back()}});
    run.clear();
  };
  for (const Row& row : readings) {
    // The flaw: a reading of exactly 90 is not above 90, but it counts here.
    if (row.get<int>("percent") >= BUSY_ABOVE) run.push_back(row.get<long long>("at"));
    else close();
  }
  close();
  return periods;
}

void setup(Router& app) {
  // Why: saves one reading; 201 or 400.
  app.post("/machines/{machine_id}/readings", 201, [](std::string machine_id, Reading body) -> Json {
    if (body.at < 0 || body.percent < 0 || body.percent > 100) fail(400, "invalid_reading");
    try {
      // Why ON CONFLICT: a reading sent again takes the place of the first, so it counts once.
      db.exec("INSERT INTO readings (machine_id, at, percent) VALUES ($1, $2, $3) "
              "ON CONFLICT (machine_id, at) DO UPDATE SET percent = EXCLUDED.percent",
              machine_id, body.at, body.percent);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"at", body.at}};
  });

  // Why: the graph, one point for each hour with readings.
  app.get("/machines/{machine_id}/hours", [](std::string machine_id, Query<Range> range) -> Json {
    long long first = range->first, last = range->last;
    if (first < 0 || last < first || last - first >= MAX_HOURS) fail(400, "invalid_range");
    try {
      // Why grouped by the database: at most a week of one machine goes through the key, and only hours come back.
      auto rows = db.query("SELECT at / 3600 AS hour, MIN(percent), MAX(percent), COUNT(*) FROM readings "
                           "WHERE machine_id = $1 AND at >= $2 AND at < $3 GROUP BY at / 3600 ORDER BY at / 3600",
                           machine_id, first * HOUR_S, (last + 1) * HOUR_S);
      Json hours = Json::array();
      for (const Row& row : rows)
        hours.push_back({{"hour", row[0]}, {"min", row[1]}, {"max", row[2]}, {"count", row[3]}});
      return {{"hours", hours}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: the times of one day at which the machine was too busy.
  app.get("/machines/{machine_id}/busy", [](std::string machine_id, Query<Day> query) -> Json {
    long long day = query->day;
    if (day < 0) fail(400, "invalid_day");
    try {
      auto rows = db.query("SELECT at, percent FROM readings "
                           "WHERE machine_id = $1 AND at >= $2 AND at < $3 ORDER BY at",
                           machine_id, day * DAY_S, (day + 1) * DAY_S);
      return {{"periods", busy_periods(rows)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
