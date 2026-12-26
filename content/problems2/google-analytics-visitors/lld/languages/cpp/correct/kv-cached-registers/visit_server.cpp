// visit_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): key-value and a cache; a day is 64 small items of registers, each rewritten only if it is still the
// version read. Why only HTTP here: routes, bodies and status codes; the counting and the stores are in visitors.h.
#include "katta.h"
#include "visitors.h"
using namespace katta;

// Why made here: one client for each copy of the server, handed to the only struct that uses them.
RegisterStore store{Kv("registers"), Redis("visit_cache")};
VisitorCounter counter{store};
// Why 31: a month of days, about half a megabyte, can still be read and put together within 100 ms.
constexpr int MAX_DAYS = 31;

// Why a struct: the body is declared with its fields; the front door has already checked their types.
struct Visit {
  std::string person_id;
  std::string page;
  std::string day;
  static auto fields() {
    return std::tuple(field("person_id", &Visit::person_id), field("page", &Visit::page), field("day", &Visit::day));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The date, or nothing. Why the form is checked too: other spellings are not the described one.
std::optional<std::chrono::sys_days> as_day(const std::string& text) {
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

// The answer of both questions: {"visitors": n}.
Json count(const std::string& page, std::chrono::sys_days first, std::chrono::sys_days last) {
  try {
    return {{"visitors", counter.count(page, first, last)}};
  } catch (const KvError&) {
    fail(503, "unavailable");
  }
}

void setup(Router& app) {
  // Why nothing about the person is kept: only the register the person raises.
  app.post("/visits", 202, [](Visit body) -> Json {
    if (!as_day(body.day)) fail(400, "invalid_day");
    try {
      counter.add(body.page, body.day, body.person_id);
    } catch (const KvError&) {
      fail(503, "unavailable");
    }
    return {{"saved", true}};
  });

  // One day is a range of one.
  app.get("/pages/{page}/visitors/{day}", [](std::string page, std::string day) -> Json {
    auto only = as_day(day);
    if (!only) fail(400, "invalid_day");
    return count(page, *only, *only);
  });

  // Why the limit: each day of the range is read.
  app.get("/pages/{page}/visitors/{from}/{to}", [](std::string page, std::string from, std::string to) -> Json {
    auto start = as_day(from);
    auto end = as_day(to);
    if (!start || !end || *end < *start || (*end - *start).count() >= MAX_DAYS) fail(400, "invalid_range");
    return count(page, *start, *end);
  });
}
