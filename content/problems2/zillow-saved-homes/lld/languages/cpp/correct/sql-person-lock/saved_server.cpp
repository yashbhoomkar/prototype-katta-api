// saved_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; a save locks the person's row, then checks the limit and inserts.
#include <algorithm>

#include "katta.h"
using namespace katta;

Sql db("saved_db");
// Why 50: the limit of the problem.
constexpr std::size_t MAX_HOMES = 50;

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// True if the home is in the list now. Why one transaction: the lock holds until the insert is done.
bool save(const std::string& person_id, const std::string& home_id) {
  auto tx = db.begin();
  // Why an insert first: a lock needs a row, and a new person has none.
  tx.exec("INSERT INTO people (person_id) VALUES ($1) ON CONFLICT (person_id) DO NOTHING", person_id);
  tx.query("SELECT person_id FROM people WHERE person_id = $1 FOR UPDATE", person_id);
  auto homes = tx.query("SELECT home_id FROM saved WHERE person_id = $1", person_id);
  // Why this first: a home that is already there is fine also in a full list, and keeps its place.
  bool there = std::any_of(homes.begin(), homes.end(),
                           [&](const Row& row) { return row.get<std::string>("home_id") == home_id; });
  if (there || homes.size() >= MAX_HOMES) {
    tx.commit();
    return there;
  }
  tx.exec("INSERT INTO saved (person_id, home_id) VALUES ($1, $2)", person_id, home_id);
  tx.commit();
  return true;
}

void setup(Router& app) {
  // Why: saves a home; 200 or 409.
  app.put("/people/{person_id}/saved/{home_id}", [](std::string person_id, std::string home_id) -> Json {
    bool saved = false;
    // Why 503: a database that cannot be reached is not the person's mistake.
    try {
      saved = save(person_id, home_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!saved) fail(409, "list_full");
    return {{"saved", true}};
  });

  // Why no check: taking out what is not there gives the same answer.
  app.del("/people/{person_id}/saved/{home_id}", [](std::string person_id, std::string home_id) -> Json {
    try {
      db.exec("DELETE FROM saved WHERE person_id = $1 AND home_id = $2", person_id, home_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"saved", false}};
  });

  // Why one query: the index gives the list newest first.
  app.get("/people/{person_id}/saved", [](std::string person_id) -> Json {
    Json home_ids = Json::array();
    try {
      for (const Row& row : db.query("SELECT home_id FROM saved WHERE person_id = $1 ORDER BY seq DESC", person_id))
        home_ids.push_back(row["home_id"]);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"home_ids", home_ids}};
  });
}
