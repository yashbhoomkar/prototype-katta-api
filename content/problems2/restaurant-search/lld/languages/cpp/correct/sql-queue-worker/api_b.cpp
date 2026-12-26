// api_b.cpp -- the server's handlers. The same code as api_a.cpp, on a second group of servers, because one group
// can have only so many copies. Copies are set on the canvas.
// Sample (correct): listings in SQL, each change on a queue for the indexer, searches answered by a search engine and
// kept in a cache for 45 seconds.
// Why only HTTP here: routes, bodies and status codes; what both servers share is in listings.h.
#include "katta.h"
#include "listings.h"
using namespace katta;

// Why made here, at the top: one client of each for a copy of the server, handed to the only class that uses it.
Sql db("listings_db");
Search engine("restaurant_index");
Redis cache("search_cache");
Queue index_jobs("index_jobs");
ListingStore store(db);
SearchCache answers(cache);
Finder finder(engine, answers);
IndexJobs jobs(index_jobs);

// Why structs: the bodies and the query are declared here; the front door has already checked their types.
struct Listing {
  std::string name;
  std::string area;
  long long eta_minutes;
  std::vector<Json> dishes;
  static auto fields() {
    return std::tuple(field("name", &Listing::name), field("area", &Listing::area),
                      field("eta_minutes", &Listing::eta_minutes), field("dishes", &Listing::dishes));
  }
};

struct Opening {
  bool is_open;
  static auto fields() { return std::tuple(field("is_open", &Opening::is_open)); }
};

struct Wanted {
  std::string query;
  std::string area;
  static auto fields() { return std::tuple(field("query", &Wanted::query), field("area", &Wanted::area)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why 503 when it fails: the change is kept but the search would never show it; sending the request again is safe.
void publish(const std::string& restaurant_id) {
  try {
    jobs.publish(restaurant_id);
  } catch (const QueueError&) {
    fail(503, "unavailable");
  }
}

void setup(Router& app) {
  // Why: customers search for a dish in their area; 200 or 400.
  app.get("/restaurants/search", [](Query<Wanted> wanted) -> Json {
    std::string words = clean(wanted->query);
    if (words.empty()) fail(400, "empty_query");
    Json results;
    try {
      results = finder.restaurants(words, wanted->area);
    } catch (const SearchError&) {
      fail(503, "unavailable");
    }
    return {{"query", words}, {"area", wanted->area}, {"results", results}};
  });

  // Why: a restaurant lists itself; 200 or 400.
  app.put("/restaurants/{restaurant_id}", [](std::string restaurant_id, Listing body) -> Json {
    std::set<std::string> dishes;
    for (const Json& dish : body.dishes) dishes.insert(clean(dish.get<std::string>()));
    dishes.erase("");
    // Why before anything is kept: a refused listing changes nothing.
    if (dishes.empty()) fail(400, "empty_menu");
    if (body.eta_minutes < 1) fail(400, "invalid_eta");
    bool is_open = false;
    try {
      is_open = store.save(restaurant_id, body.name, body.area, body.eta_minutes, dishes);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    publish(restaurant_id);
    return {{"restaurant_id", restaurant_id}, {"dishes", dishes.size()}, {"is_open", is_open}};
  });

  // Why: a restaurant opens or closes; 200 or 404.
  app.put("/restaurants/{restaurant_id}/open", [](std::string restaurant_id, Opening body) -> Json {
    std::optional<Json> dishes;
    try {
      dishes = store.set_open(restaurant_id, body.is_open);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!dishes) fail(404, "unknown_restaurant");
    publish(restaurant_id);
    return {{"restaurant_id", restaurant_id}, {"dishes", dishes->size()}, {"is_open", body.is_open}};
  });
}
