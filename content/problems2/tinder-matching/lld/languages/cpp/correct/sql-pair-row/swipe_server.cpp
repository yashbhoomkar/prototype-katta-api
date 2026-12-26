// swipe_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; one row for each pair, locked by the write of a swipe until the match is recorded.
#include "katta.h"
using namespace katta;

Sql db("swipe_db");

// Why a struct: the body of a swipe. "from" is a fine name for a field here.
struct Swipe {
  std::string from;
  std::string to;
  bool yes;
  static auto fields() {
    return std::tuple(field("from", &Swipe::from), field("to", &Swipe::to), field("yes", &Swipe::yes));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// True if this person's yes made the match. Why one transaction: the swipe, the match and both lists belong together.
bool record(const std::string& me, const std::string& other, bool yes) {
  const std::string low = std::min(me, other);
  const std::string high = std::max(me, other);
  const std::string mine = me == low ? "low_yes" : "high_yes";
  auto tx = db.begin();
  // Why the write comes first: it locks the row, so the other swipe of the pair waits and then sees this one.
  const std::string write = "INSERT INTO pairs (low, high, " + mine + ") VALUES ($1, $2, $3) "
                            "ON CONFLICT (low, high) DO UPDATE SET " + mine + " = EXCLUDED." + mine +
                            " WHERE pairs.matched_by IS NULL RETURNING low_yes, high_yes";
  auto row = tx.query_one(write, low, high, yes);
  if (!row) {
    // Why: there is a match already, which no swipe changes.
    auto match = tx.query_one("SELECT matched_by FROM pairs WHERE low = $1 AND high = $2", low, high);
    const bool mine_made_it = match->get<std::string>("matched_by") == me;
    tx.commit();
    return mine_made_it;
  }
  const bool both = row->get<std::optional<bool>>("low_yes").value_or(false) &&
                    row->get<std::optional<bool>>("high_yes").value_or(false);
  if (both) {
    tx.exec("UPDATE pairs SET matched_by = $1 WHERE low = $2 AND high = $3", me, low, high);
    tx.exec("INSERT INTO matches (person_id, other_id) VALUES ($1, $2), ($3, $4)", me, other, other, me);
  }
  tx.commit();
  return both;
}

void setup(Router& app) {
  // Why the check first: nothing is saved for a person who swipes themselves.
  app.post("/swipes", [](Swipe body) -> Json {
    if (body.from == body.to) fail(400, "same_person");
    try {
      return {{"match", record(body.from, body.to, body.yes)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why only the matches table: a yes without a match is never shown.
  app.get("/people/{person_id}/matches", [](std::string person_id) -> Json {
    try {
      std::vector<std::string> ids;
      for (const auto& row : db.query("SELECT other_id FROM matches WHERE person_id = $1 ORDER BY other_id", person_id))
        ids.push_back(row.get<std::string>("other_id"));
      return {{"person_ids", ids}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
