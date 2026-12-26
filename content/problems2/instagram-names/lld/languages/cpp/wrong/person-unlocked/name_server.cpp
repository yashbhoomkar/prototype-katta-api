// name_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Reads the person's name without a lock.
#include <algorithm>

#include "katta.h"
using namespace katta;

Sql db("name_db");
// Why: the limits the problem sets.
constexpr long long CLOSED_S = 30 * 86400;
constexpr std::size_t MAX_NAME = 30;

// Why a struct: the body is declared here; the front door has already checked its types.
struct Person {
  std::string person_id;
  static auto fields() { return std::tuple(field("person_id", &Person::person_id)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why: a name is compared and stored in small letters.
std::string lower(std::string name) {
  for (char& c : name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  return name;
}

// 1 to 30 of small letters, digits, '.' and '_'.
bool good_name(const std::string& name) {
  return !name.empty() && name.size() <= MAX_NAME &&
         name.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789._") == std::string::npos;
}

// The person's current name. Why an insert first: a lock needs a row, and a new person has none.
std::optional<std::string> lock(const Transaction& tx, const std::string& person_id) {
  tx.exec("INSERT INTO people (person_id) VALUES ($1) ON CONFLICT (person_id) DO NOTHING", person_id);
  // The flaw: no lock, so two changes of one person at once both see the same old name.
  auto row = tx.query_one("SELECT name FROM people WHERE person_id = $1", person_id);
  return row->get<std::optional<std::string>>("name");
}

// Why the person in the condition: only a name that is theirs is closed. Returns when it is free again.
long long close(const Transaction& tx, const std::string& name, const std::string& person_id) {
  long long until = now_ms() / 1000 + CLOSED_S;
  tx.exec("UPDATE names SET person_id = NULL, free_from = $1 WHERE name = $2 AND person_id = $3",
          until, name, person_id);
  return until;
}

// True if the name is the person's now. Why one statement: two people cannot both pass its condition.
bool claim(const Transaction& tx, const std::string& name, const std::string& person_id) {
  return tx.exec("INSERT INTO names (name, person_id) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE "
                 "SET person_id = EXCLUDED.person_id, free_from = NULL "
                 "WHERE names.person_id = $3 OR names.free_from <= $4",
                 name, person_id, person_id, now_ms() / 1000) == 1;
}

void setup(Router& app) {
  // Why one transaction: the new name is taken and the old one closed together, or neither.
  app.put("/names/{name}", 201, [](std::string raw, Person body) -> Json {
    std::string name = lower(raw);
    if (!good_name(name)) fail(400, "invalid_name");
    bool got = false;
    try {
      auto tx = db.begin();
      auto old = lock(tx, body.person_id);
      got = old == name || claim(tx, name, body.person_id);
      if (got && old != name) {
        if (old) close(tx, *old, body.person_id);
        tx.exec("UPDATE people SET name = $1 WHERE person_id = $2", name, body.person_id);
      }
      tx.commit();
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!got) fail(409, "taken");
    return {{"name", name}};
  });

  // Why the lock first: the person must not take another name while this one is closed.
  app.del("/names/{name}", [](std::string raw, Person body) -> Json {
    std::string name = lower(raw);
    std::optional<std::string> owner;
    long long until = 0;
    try {
      auto tx = db.begin();
      lock(tx, body.person_id);
      auto row = tx.query_one("SELECT person_id FROM names WHERE name = $1", name);
      if (row) owner = row->get<std::optional<std::string>>("person_id");
      if (owner == body.person_id) {
        until = close(tx, name, body.person_id);
        tx.exec("UPDATE people SET name = NULL WHERE person_id = $1", body.person_id);
      }
      tx.commit();
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!owner) fail(404, "not_found");
    if (owner != body.person_id) fail(403, "not_yours");
    return {{"free_from", until}};
  });

  // Why one row by its key: this is most of the traffic.
  app.get("/names/{name}", [](std::string raw) -> Json {
    std::string name = lower(raw);
    if (!good_name(name)) fail(400, "invalid_name");
    std::optional<Row> row;
    try {
      row = db.query_one("SELECT person_id, free_from FROM names WHERE name = $1", name);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    bool available = !row || ((*row)["person_id"].is_null() && row->get<long long>("free_from") * 1000 <= now_ms());
    return {{"available", available}};
  });
}
