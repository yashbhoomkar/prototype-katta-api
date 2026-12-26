// earning_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Starts the week on Sunday.
#include <chrono>

#include "katta.h"
using namespace katta;

Sql db("earning_db");
// Why: the limit of the problem.
constexpr int MAX_CENTS = 1000000;

// Why structs: the body and the query values are declared with their fields; the front door has checked their types.
struct Earning {
  std::string trip_id;
  long long cents;
  std::string day;
  static auto fields() {
    return std::tuple(field("trip_id", &Earning::trip_id), field("cents", &Earning::cents),
                      field("day", &Earning::day));
  }
};

struct DayQuery {
  std::string day;
  static auto fields() { return std::tuple(field("day", &DayQuery::day)); }
};

struct WeekQuery {
  std::string week;
  static auto fields() { return std::tuple(field("week", &WeekQuery::week)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// True if the text is written as the form says, where a '9' of the form stands for any digit.
bool written_as(const std::string& text, std::string_view form) {
  if (text.size() != form.size()) return false;
  for (std::size_t i = 0; i < text.size(); ++i) {
    if (form[i] == '9' ? (text[i] < '0' || text[i] > '9') : text[i] != form[i]) return false;
  }
  return true;
}

// The date of "2026-12-07". Why the form too: only this one spelling is the described one.
std::chrono::sys_days date_of(const std::string& day) {
  if (written_as(day, "9999-99-99")) {
    int year = std::stoi(day.substr(0, 4));
    std::chrono::year_month_day date{std::chrono::year(year), std::chrono::month(std::stoi(day.substr(5, 2))),
                                     std::chrono::day(std::stoi(day.substr(8, 2)))};
    if (year >= 1 && date.ok()) return std::chrono::sys_days(date);
  }
  fail(400, "invalid_day");
}

// The Monday of "2026-W50". Why the Thursday is looked at: a week belongs to the year its Thursday is in, so a week
// 53 exists only in some years.
std::chrono::sys_days monday_of(const std::string& text) {
  using namespace std::chrono;
  if (written_as(text, "9999-W99")) {
    year of(std::stoi(text.substr(0, 4)));
    int week = std::stoi(text.substr(6, 2));
    // The 4th of January is always in week 1.
    sys_days fourth = year_month_day(of, January, std::chrono::day(4));
    sys_days monday = fourth - days(weekday(fourth).iso_encoding() - 1) + weeks(week - 1);
    if (static_cast<int>(of) >= 1 && week >= 1 && year_month_day(monday + days(3)).year() == of) return monday;
  }
  fail(400, "invalid_week");
}

// A day as the text "2026-01-31".
std::string iso(std::chrono::sys_days day) {
  std::chrono::year_month_day date{day};
  auto digits = [](int number, std::size_t width) {
    auto text = std::to_string(number);
    return std::string(width - text.size(), '0') + text;
  };
  return digits(static_cast<int>(date.year()), 4) + "-" + digits(static_cast<unsigned>(date.month()), 2) + "-" +
         digits(static_cast<unsigned>(date.day()), 2);
}

// Why both before any write: a refused earning must leave nothing behind.
void check(const Earning& body) {
  if (body.cents < 1 || body.cents > MAX_CENTS) fail(400, "invalid_amount");
  date_of(body.day);
}

// Why one query for a day and for a week: both are a range of days, so they can never disagree.
Json total(const std::string& driver_id, std::chrono::sys_days first, std::chrono::sys_days last) {
  try {
    auto row = db.query_one("SELECT COALESCE(SUM(cents), 0), COUNT(*) FROM earnings "
                            "WHERE driver_id = $1 AND day >= $2 AND day <= $3", driver_id, iso(first), iso(last));
    return {{"cents", row->get<long long>(0)}, {"trips", row->get<long long>(1)}};
  } catch (const DbUnavailable&) {
    fail(503, "unavailable");
  }
}

void setup(Router& app) {
  // Why one statement: the key lets only the first report of a trip in, also when two arrive together.
  app.post("/drivers/{driver_id}/earnings", 201, [](std::string driver_id, Earning body) -> Json {
    check(body);
    try {
      db.exec("INSERT INTO earnings (driver_id, trip_id, day, cents) VALUES ($1, $2, $3, $4) "
              "ON CONFLICT (driver_id, trip_id) DO NOTHING", driver_id, body.trip_id, body.day, body.cents);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"trip_id", body.trip_id}};
  });

  // Why a range of one day: the same query serves the week.
  app.get("/drivers/{driver_id}/days", [](std::string driver_id, Query<DayQuery> query) -> Json {
    auto date = date_of(query->day);
    return total(driver_id, date, date);
  });

  // Why six days from the first to the last: a week has seven.
  app.get("/drivers/{driver_id}/weeks", [](std::string driver_id, Query<WeekQuery> query) -> Json {
    auto monday = monday_of(query->week);
    // The flaw: the range is taken from the Sunday before to the Saturday.
    return total(driver_id, monday - std::chrono::days(1), monday + std::chrono::days(5));
  });
}
