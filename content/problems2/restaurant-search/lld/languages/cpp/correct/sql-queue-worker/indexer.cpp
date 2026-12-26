// indexer.cpp -- the worker that puts changed restaurants into the search engine. Copies are set on the canvas.
// Sample (correct): the message only names the restaurant; the worker writes what the database holds now, so a
// message that comes twice or late still writes the newest listing.
#include <set>
#include <sstream>

#include "katta.h"
using namespace katta;

Sql db("listings_db");
Search engine("restaurant_index");

// Why the whole document each time: writing it twice gives the same index. An error leaves the message for later.
void on_message(const Message& msg) {
  std::string restaurant_id = msg.json()["restaurant_id"].get<std::string>();
  auto row = db.query_one("SELECT name, area, eta_minutes, dishes, is_open FROM restaurants WHERE id = $1",
                          restaurant_id);
  if (!row) return;
  Json dishes = Json::parse(row->get<std::string>("dishes"));
  // Why words holds the whole dishes too: a search matches either, with one exact lookup.
  std::set<std::string> words;
  for (const Json& dish : dishes) {
    words.insert(dish.get<std::string>());
    std::istringstream parts(dish.get<std::string>());
    for (std::string word; parts >> word;) words.insert(word);
  }
  engine.index("restaurants", restaurant_id,
               {{"rid", restaurant_id}, {"name", (*row)["name"]}, {"area", (*row)["area"]},
                {"eta", (*row)["eta_minutes"]}, {"open", row->get<bool>("is_open")}, {"dishes", dishes},
                {"words", std::vector<std::string>(words.begin(), words.end())}});
}
