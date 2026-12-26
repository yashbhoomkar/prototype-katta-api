// dot_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Refuses the largest allowed value.
#include <map>

#include "katta.h"
using namespace katta;

Sql db("dot_db");
// Why 60 s: the dot is grey after that long without a report.
constexpr long long ONLINE_S = 60;
// Why 100: the most ids in one question.
constexpr std::size_t MAX_IDS = 100;

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The people asked for, as text. Why before any store: a question that is too long costs nothing.
std::vector<std::string> asked(const Json& body) {
  Json ids = body.value("ids", Json::array());
  // The flaw: 100 ids are allowed, but they are refused here.
  if (ids.size() >= MAX_IDS) fail(400, "too_many_ids");
  std::vector<std::string> out;
  for (const Json& id : ids) out.push_back(id.is_string() ? id.get<std::string>() : id.dump());
  return out;
}

// One entry for each id, in the order asked. Why no last_seen for a person never seen: there is no time to show.
Json answer(const std::vector<std::string>& ids, std::map<std::string, long long>& seen) {
  long long now = now_ms();
  Json people = Json::array();
  for (const std::string& person_id : ids) {
    long long at = seen[person_id];
    Json entry = {{"person_id", person_id}, {"online", at && now - at < ONLINE_S * 1000}};
    if (at) entry["last_seen"] = at / 1000;
    people.push_back(entry);
  }
  return {{"people", people}};
}

void setup(Router& app) {
  // Why one statement: many reports of one person need no read, and an older one cannot set the time back.
  app.put("/people/{person_id}/here", [](std::string person_id) -> Json {
    try {
      db.exec("INSERT INTO seen (person_id, at_ms) VALUES ($1, $2) "
              "ON CONFLICT (person_id) DO UPDATE SET at_ms = EXCLUDED.at_ms WHERE seen.at_ms < EXCLUDED.at_ms",
              person_id, now_ms());
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"online", true}};
  });

  // Why one query with all ids: one round trip, not one for each person.
  app.post("/people/online", [](Json body) -> Json {
    std::vector<std::string> ids = asked(body);
    std::map<std::string, long long> seen;
    if (ids.empty()) return answer(ids, seen);
    std::string marks;
    std::vector<Json> values;
    for (const std::string& id : ids) {
      values.push_back(id);
      marks += (marks.empty() ? "$" : ", $") + std::to_string(values.size());
    }
    try {
      for (const Row& row : db.query("SELECT person_id, at_ms FROM seen WHERE person_id IN (" + marks + ")", values))
        seen[row.get<std::string>("person_id")] = row.get<long long>("at_ms");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return answer(ids, seen);
  });
}
