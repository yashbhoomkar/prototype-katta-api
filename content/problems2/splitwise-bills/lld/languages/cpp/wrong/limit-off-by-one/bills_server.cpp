// bills_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Refuses the largest allowed value.
#include <algorithm>
#include <set>

#include "katta.h"
using namespace katta;

Sql db("bills_db");
// Why: the limits of the problem.
constexpr std::size_t MIN_PEOPLE = 2;
constexpr std::size_t MAX_PEOPLE = 50;

// Why structs: the bodies are declared with their limits; the front door has already checked them.
struct Group {
  std::vector<Json> people;
  static auto fields() { return std::tuple(field("people", &Group::people)); }
};

struct Bill {
  std::string bill_key;
  std::string paid_by;
  long long cents;
  std::vector<Json> shared_by;
  static auto fields() {
    return std::tuple(field("bill_key", &Bill::bill_key).length(1, 64), field("paid_by", &Bill::paid_by),
                      field("cents", &Bill::cents).min(1).max(10000000),
                      field("shared_by", &Bill::shared_by).length(1, 50));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why different names: a balance is kept by name.
bool people_ok(const std::vector<Json>& people) {
  // The flaw: >= instead of >, so a group of exactly the largest size is refused.
  if (people.size() < MIN_PEOPLE || people.size() >= MAX_PEOPLE) return false;
  std::set<std::string> names;
  for (const Json& person : people) {
    if (!person.is_string() || person.get<std::string>().empty()) return false;
    names.insert(person.get<std::string>());
  }
  return names.size() == people.size();
}

// Person -> cents. Why the first ones get one more: the parts then add up to the bill, so balances add up to zero.
std::map<std::string, long long> changes(const Bill& body) {
  std::vector<std::string> sharers;
  for (const Json& person : body.shared_by) {
    auto name = person.get<std::string>();
    if (std::ranges::find(sharers, name) == sharers.end()) sharers.push_back(name);
  }
  auto count = static_cast<long long>(sharers.size());
  long long each = body.cents / count, extra = body.cents % count;
  std::map<std::string, long long> change = {{body.paid_by, body.cents}};
  for (long long i = 0; i < count; ++i) change[sharers[i]] -= each + (i < extra ? 1 : 0);
  return change;
}

// Why every name: a balance of a stranger would never be listed, and the group would not add up to zero.
bool known(const std::vector<Json>& people, const Bill& body) {
  auto there = [&](const Json& person) { return std::ranges::find(people, person) != people.end(); };
  return there(body.paid_by) && std::ranges::all_of(body.shared_by, there);
}

// The people of a group in their order, or nothing.
std::optional<std::vector<Json>> people_of(const std::string& group_id) {
  auto row = db.query_one("SELECT people FROM bill_groups WHERE group_id = $1", group_id);
  if (!row) return std::nullopt;
  return Json::parse(row->get<std::string>("people")).get<std::vector<Json>>();
}

// The bill_id. Why one transaction: a bill is there with all its lines, or not at all.
std::string add(const std::string& group_id, const Bill& body) {
  auto people = people_of(group_id);
  if (!people) fail(404, "not_found");
  if (!known(*people, body)) fail(400, "unknown_person");
  auto change = changes(body);
  auto tx = db.begin();
  // Why the insert decides: a second copy of the bill_key waits for the first and then adds nothing.
  auto added = tx.query_one("INSERT INTO bills (group_id, bill_key, bill_id) VALUES ($1, $2, $3) "
                            "ON CONFLICT (group_id, bill_key) DO NOTHING RETURNING bill_id",
                            group_id, body.bill_key, random_id());
  if (!added) {
    auto old = tx.query_one("SELECT bill_id FROM bills WHERE group_id = $1 AND bill_key = $2", group_id, body.bill_key);
    auto bill_id = old->get<std::string>("bill_id");
    tx.commit();
    return bill_id;
  }
  // Why one statement: no round trip for each person.
  std::string marks;
  std::vector<Json> values;
  for (const auto& [person, cents] : change) {
    auto n = values.size();
    marks += (marks.empty() ? "($" : ", ($") + std::to_string(n + 1) + ", $" + std::to_string(n + 2) + ", $" +
             std::to_string(n + 3) + ", $" + std::to_string(n + 4) + ")";
    values.insert(values.end(), {group_id, body.bill_key, person, cents});
  }
  tx.exec("INSERT INTO bill_lines (group_id, bill_key, person, cents) VALUES " + marks, values);
  auto bill_id = added->get<std::string>("bill_id");
  tx.commit();
  return bill_id;
}

void setup(Router& app) {
  // Why: a new group of people; 201 or 400.
  app.post("/groups", 201, [](Group body) -> Json {
    if (!people_ok(body.people)) fail(400, "invalid_people");
    auto group_id = random_id();
    try {
      db.exec("INSERT INTO bill_groups (group_id, people) VALUES ($1, $2)", group_id, Json(body.people).dump());
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"group_id", group_id}};
  });

  // Why: a bill counts once for its bill_key; 201, 404 or 400.
  app.post("/groups/{group_id}/bills", 201, [](std::string group_id, Bill body) -> Json {
    try {
      return {{"bill_id", add(group_id, body)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why in the order of people: the description lists them so.
  app.get("/groups/{group_id}/balances", [](std::string group_id) -> Json {
    std::optional<std::vector<Json>> people;
    std::map<std::string, long long> totals;
    try {
      people = people_of(group_id);
      for (const auto& row : db.query("SELECT person, SUM(cents) AS total FROM bill_lines WHERE group_id = $1 "
                                      "GROUP BY person", group_id)) {
        totals[row.get<std::string>("person")] = row.get<long long>("total");
      }
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!people) fail(404, "not_found");
    Json balances = Json::array();
    for (const Json& person : *people) {
      balances.push_back({{"person", person}, {"cents", totals[person.get<std::string>()]}});
    }
    return {{"balances", balances}};
  });
}
