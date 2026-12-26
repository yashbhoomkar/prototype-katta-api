// change_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): wide-column store; the change is saved under its key and then written into a table for each list.
#include "katta.h"
using namespace katta;

Cql db("change_rows");

// Why 50: the page size of the problem.
constexpr std::size_t PAGE = 50;
// Why these two: the latest time and day the problem takes.
constexpr long long MAX_AT = 9999999999, MAX_DAY = 999999;
// Why 86400: the seconds of a day.
constexpr long long DAY_S = 86400;

// Why any object: the fields of a change are checked and turned into text here.
using Body = std::map<std::string, Json>;

// One change as the tables hold it.
struct Change {
  std::string change_id, who, what, item_id;
  long long day;
  std::string pos;
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why: a value that is missing or no text is still read as a text.
std::string text(const Body& body, const std::string& key) {
  auto found = body.find(key);
  if (found == body.end() || found->second.is_null()) return "None";
  return found->second.is_string() ? found->second.get<std::string>() : found->second.dump();
}

// The change to write. Why the id is made from the key: a repeat then has the same id without any read.
Change checked(const Body& body) {
  auto found = body.find("at");
  if (found == body.end() || !found->second.is_integer()) fail(400, "invalid_time");
  auto at = found->second.get<long long>();
  if (at < 0 || at > MAX_AT) fail(400, "invalid_time");
  auto change_id = sha256(text(body, "change_key")).substr(0, 32);
  // Why a text with a fixed width: it sorts by time, and the id keeps two changes of one second apart.
  auto digits = std::to_string(at);
  auto pos = std::string(10 - digits.size(), '0') + digits + "." + change_id;
  return {change_id, text(body, "who"), text(body, "what"), text(body, "item_id"), at / DAY_S, pos};
}

// Why only digits: the number reading of the language takes more forms than a day has.
long long day_number(const std::string& day) {
  long long number = 0;
  if (day.empty()) fail(400, "invalid_day");
  for (char c : day) {
    if (c < '0' || c > '9') fail(400, "invalid_day");
    number = number * 10 + (c - '0');
    if (number > MAX_DAY) fail(400, "invalid_day");
  }
  return number;
}

// Why the empty text for start: every place sorts after it.
std::string start_of(const std::string& after) { return after == "start" ? "" : after; }

// One page of a list. Why the rows are clustered by their place: a page is one short read.
template <class... Values> Json page_of(const char* query, const Values&... values) {
  std::vector<Row> rows;
  try {
    rows = db.query(query, values...);
  } catch (const CqlError&) {
    fail(503, "unavailable");
  }
  // Why one row more than a page was read: it tells whether a change follows.
  Json changes = Json::array();
  for (std::size_t i = 0; i < rows.size() && i < PAGE; ++i) {
    changes.push_back({{"change_id", rows[i]["change_id"]}, {"who", rows[i]["who"]}, {"what", rows[i]["what"]}});
  }
  std::string next = rows.size() > PAGE ? rows[PAGE - 1].get<std::string>("pos") : "end";
  return {{"changes", changes}, {"next", next}};
}

// Why structs: the query values of the two lists, with their defaults.
struct ItemQuery {
  std::string after;
  static auto fields() { return std::tuple(field("after", &ItemQuery::after).or_else("start")); }
};

struct PersonQuery {
  std::string day;
  std::string after;
  static auto fields() {
    return std::tuple(field("day", &PersonQuery::day), field("after", &PersonQuery::after).or_else("start"));
  }
};

void setup(Router& app) {
  // Why IF NOT EXISTS: only the first text of a key is kept. The lists always get the kept one, also on a repeat,
  // so a change whose first try failed half way is completed.
  app.post("/changes", 201, [](Body body) -> Json {
    auto c = checked(body);
    try {
      auto row = db.query_one("INSERT INTO changes (change_id, who, what, item_id, on_day, pos) "
                              "VALUES (?, ?, ?, ?, ?, ?) IF NOT EXISTS",
                              c.change_id, c.who, c.what, c.item_id, c.day, c.pos);
      if (row && !row->get<bool>("[applied]")) {
        c = {c.change_id, row->get<std::string>("who"), row->get<std::string>("what"),
             row->get<std::string>("item_id"), row->get<long long>("on_day"), row->get<std::string>("pos")};
      }
      db.exec("INSERT INTO by_item (item_id, pos, change_id, who, what) VALUES (?, ?, ?, ?, ?)",
              c.item_id, c.pos, c.change_id, c.who, c.what);
      db.exec("INSERT INTO by_person (who, on_day, pos, change_id, what) VALUES (?, ?, ?, ?, ?)",
              c.who, c.day, c.pos, c.change_id, c.what);
    } catch (const CqlError&) {
      fail(503, "unavailable");
    }
    return {{"change_id", c.change_id}};
  });

  // Why its own table: the changes of one thing lie together, in order.
  app.get("/items/{item_id}/changes", [](std::string item_id, Query<ItemQuery> query) -> Json {
    return page_of("SELECT pos, change_id, who, what FROM by_item WHERE item_id = ? AND pos > ? LIMIT ?",
                   item_id, start_of(query->after), PAGE + 1);
  });

  // Why person and day in the key: one day of a busy account does not share its place with all its years.
  app.get("/people/{who}/changes", [](std::string who, Query<PersonQuery> query) -> Json {
    return page_of("SELECT pos, change_id, who, what FROM by_person WHERE who = ? AND on_day = ? AND pos > ? LIMIT ?",
                   who, day_number(query->day), start_of(query->after), PAGE + 1);
  });
}
