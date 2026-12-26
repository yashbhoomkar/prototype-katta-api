// views_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; the whole list in one row, written only if nobody changed it since it was read.
#include <algorithm>
#include <functional>

#include "katta.h"
using namespace katta;

Sql db("views_db");
// Why 20: the length of the list (the problem).
constexpr std::size_t SHOWN = 20;
// Why 8: a few devices of one person report at once; a loop without an end could never answer.
constexpr int MAX_TRIES = 8;

// Product id to the time it was seen.
using Views = std::map<std::string, long long>;

// Why a struct: the body is declared with its fields; the front door has already checked their types.
struct View {
  std::string product_id;
  long long at;
  static auto fields() { return std::tuple(field("product_id", &View::product_id), field("at", &View::at)); }
};

// What one person's row holds; version 0 is a person who was never saved.
struct Saved {
  Views views;
  long long cleared = -1;
  long long version = 0;
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The person's list, clear mark and version.
Saved read(const std::string& person_id) {
  auto row = db.query_one("SELECT list_json, cleared, version FROM lists WHERE person_id = $1", person_id);
  if (!row) return {};
  return {Json::parse(row->get<std::string>("list_json")).get<Views>(), row->get<long long>("cleared"),
          row->get<long long>("version")};
}

// True if saved. Why the conditions: another request may have changed the row after our read.
bool write(const std::string& person_id, const Saved& next, long long version) {
  auto list_json = Json(next.views).dump();
  if (version == 0) {
    return db.query_one("INSERT INTO lists (person_id, list_json, cleared, version) VALUES ($1, $2, $3, 1) "
                        "ON CONFLICT (person_id) DO NOTHING RETURNING person_id",
                        person_id, list_json, next.cleared)
        .has_value();
  }
  return db.query_one("UPDATE lists SET list_json = $1, cleared = $2, version = version + 1 "
                      "WHERE person_id = $3 AND version = $4 RETURNING person_id",
                      list_json, next.cleared, person_id, version)
      .has_value();
}

// Reads, edits and writes until nobody was in between. `edit` changes what was read, or says false to save nothing.
void change(const std::string& person_id, const std::function<bool(Saved&)>& edit) {
  try {
    for (int attempt = 0; attempt < MAX_TRIES; ++attempt) {
      auto saved = read(person_id);
      auto version = saved.version;
      if (!edit(saved) || write(person_id, saved, version)) return;
    }
  } catch (const DbUnavailable&) {
    // Why nothing here: the database did not answer, which is the same 503 as too many tries
  }
  fail(503, "unavailable");
}

// The product ids, the newest first. Why both keys: views of the same second are ordered by the product id.
std::vector<std::string> newest_first(const Views& views) {
  std::vector<std::pair<long long, std::string>> keys;
  for (const auto& [product_id, at] : views) keys.emplace_back(-at, product_id);
  std::sort(keys.begin(), keys.end());
  std::vector<std::string> out;
  for (const auto& key : keys) out.push_back(key.second);
  return out;
}

void setup(Router& app) {
  // Why: puts the product into the list unless a clear or a newer view of it says otherwise.
  app.post("/people/{person_id}/views", 201, [](std::string person_id, View view) -> Json {
    if (view.at < 0) fail(400, "invalid_time");
    change(person_id, [&](Saved& saved) {
      auto old = saved.views.find(view.product_id);
      if (view.at <= saved.cleared || (old != saved.views.end() && view.at <= old->second)) return false;
      saved.views[view.product_id] = view.at;
      // Why cut here: nothing behind the 20th is ever shown, so the row stays small.
      auto order = newest_first(saved.views);
      for (std::size_t i = SHOWN; i < order.size(); ++i) saved.views.erase(order[i]);
      return true;
    });
    return {{"product_id", view.product_id}};
  });

  // Why one read: the list is one row.
  app.get("/people/{person_id}/views", [](std::string person_id) -> Json {
    try {
      return {{"product_ids", newest_first(read(person_id).views)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why the mark: a late view that is not newer than what was cleared stays out.
  app.del("/people/{person_id}/views", [](std::string person_id) -> Json {
    change(person_id, [](Saved& saved) {
      if (saved.views.empty()) return false;
      // The newest time in the list becomes the mark.
      long long newest = 0;
      for (const auto& [product_id, at] : saved.views) newest = std::max(newest, at);
      saved.cleared = newest;
      saved.views.clear();
      return true;
    });
    return {{"cleared", true}};
  });
}
