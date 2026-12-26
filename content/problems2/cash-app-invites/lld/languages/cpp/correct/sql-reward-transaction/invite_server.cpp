// invite_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; one transaction locks the friend and the inviter and gives both rewards.
#include <set>

#include "katta.h"
using namespace katta;

// Why these: the reward and the limit the problem sets.
constexpr int REWARD_CENTS = 500;
constexpr int MAX_FRIENDS = 20;
Sql db("invite_db");

// Why structs: the bodies are declared here; the front door has already checked their types.
struct Join {
  std::string friend_id;
  static auto fields() { return std::tuple(field("friend_id", &Join::friend_id)); }
};

struct Payment {
  std::string payment_id;
  static auto fields() { return std::tuple(field("payment_id", &Payment::payment_id)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why 10 random signs: two people practically never get the same, and a code cannot be guessed.
std::string new_code() { return random_id(8).substr(0, 10); }

// Why 5: clashes are rare among 30 million codes; five in a row mean something else is wrong.
constexpr int CODE_TRIES = 5;

// Why: a lock and an update need a row, and a new person has none.
void make_row(const std::string& person_id) {
  db.exec("INSERT INTO people (person_id, friends, cents) VALUES ($1, 0, 0) ON CONFLICT (person_id) DO NOTHING",
          person_id);
}

// False if the friend had joined before. Why one update with the condition: of two codes only one is written.
bool record_join(const std::string& owner, const std::string& friend_id) {
  make_row(friend_id);
  // Why the inviter is kept only before a first payment: a join after it gives no reward.
  return db.exec("UPDATE people SET joined = 1, inviter = CASE WHEN payment_id IS NULL THEN $1 ELSE NULL END "
                 "WHERE person_id = $2 AND joined IS NULL", owner, friend_id) == 1;
}

// Nothing if the inviter is no longer `found`. Why one transaction: the payment and both rewards are saved together.
std::optional<bool> settle(const std::string& person_id, const std::string& payment_id,
                           const std::optional<std::string>& found) {
  auto tx = db.begin();
  // Why sorted (a set is): two people who invited each other must not wait for one another.
  std::set<std::string> names = {person_id};
  if (found) names.insert(*found);
  for (const std::string& name : names) tx.query("SELECT 1 FROM people WHERE person_id = $1 FOR UPDATE", name);
  auto row = tx.query_one("SELECT payment_id, inviter, rewarded FROM people WHERE person_id = $1", person_id);
  auto first = row->get<std::optional<std::string>>("payment_id");
  auto inviter = row->get<std::optional<std::string>>("inviter");
  auto rewarded = row->get<std::optional<int>>("rewarded");
  if (first) return *first == payment_id && rewarded == 1;
  if (inviter != found) return std::nullopt;
  int given = 0;
  if (inviter) {
    // Why the limit in the condition: two friends who pay at once cannot both be the 20th.
    given = tx.exec("UPDATE people SET friends = friends + 1, cents = cents + $1 WHERE person_id = $2 "
                    "AND friends < $3", REWARD_CENTS, *inviter, MAX_FRIENDS);
  }
  tx.exec("UPDATE people SET payment_id = $1, rewarded = $2, cents = cents + $3 WHERE person_id = $4",
          payment_id, given, REWARD_CENTS * given, person_id);
  tx.commit();
  return given == 1;
}

// True if this payment gave the reward. Why a loop: a join can arrive between the look and the locks.
bool pay(const std::string& person_id, const std::string& payment_id) {
  make_row(person_id);
  while (true) {
    auto row = db.query_one("SELECT inviter FROM people WHERE person_id = $1", person_id);
    auto result = settle(person_id, payment_id, row->get<std::optional<std::string>>("inviter"));
    if (result) return *result;
  }
}

void setup(Router& app) {
  // Why one statement: the first code of a person stays; the unique index refuses a code somebody else has.
  app.post("/people/{person_id}/code", 201, [](std::string person_id) -> Json {
    for (int i = 0; i < CODE_TRIES; ++i) {
      try {
        auto row = db.query_one("INSERT INTO people (person_id, code, friends, cents) VALUES ($1, $2, 0, 0) "
                                "ON CONFLICT (person_id) DO UPDATE SET code = COALESCE(people.code, EXCLUDED.code) "
                                "RETURNING code", person_id, new_code());
        return {{"code", row->get<std::string>("code")}};
      } catch (const IntegrityError&) {
        // Why try again: somebody else has this code.
      } catch (const DbUnavailable&) {
        fail(503, "unavailable");
      }
    }
    fail(503, "unavailable");
  });

  // Why the code first: an unknown code is told before anything about the friend.
  app.post("/codes/{code}/joins", 201, [](std::string code, Join body) -> Json {
    bool first = false;
    try {
      auto row = db.query_one("SELECT person_id FROM people WHERE code = $1", code);
      if (!row) fail(404, "not_found");
      std::string owner = row->get<std::string>("person_id");
      if (owner == body.friend_id) fail(400, "own_code");
      first = record_join(owner, body.friend_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!first) fail(409, "already_joined");
    return {{"joined", true}};
  });

  // Why a repeat is safe: the first payment_id is kept with what it gave.
  app.post("/people/{person_id}/first-payment", [](std::string person_id, Payment body) -> Json {
    try {
      return {{"rewarded", pay(person_id, body.payment_id)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why one row: both numbers are kept up to date by the payment.
  app.get("/people/{person_id}/rewards", [](std::string person_id) -> Json {
    try {
      auto row = db.query_one("SELECT cents, friends FROM people WHERE person_id = $1", person_id);
      if (!row) return {{"cents", 0}, {"friends", 0}};
      return {{"cents", (*row)["cents"]}, {"friends", (*row)["friends"]}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
