// groupcart_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; a row for each item; adding and locking take turns on the row of the cart.
#include "katta.h"
using namespace katta;

Sql db("groupcart_db");

// Why structs: the bodies are declared here; the front door has already checked their types.
struct Cart {
  std::string owner;
  static auto fields() { return std::tuple(field("owner", &Cart::owner)); }
};

struct Item {
  std::string person;
  std::string product_id;
  std::string item_key;
  static auto fields() {
    return std::tuple(field("person", &Item::person), field("product_id", &Item::product_id),
                      field("item_key", &Item::item_key));
  }
};

struct Lock {
  std::string person;
  static auto fields() { return std::tuple(field("person", &Lock::person)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why 12 random bytes: the id is shared as the only way into a cart, and two must never be the same.
std::string new_id() { return random_id(12); }

// The cart's owner and lock, its row held until the transaction ends. Why: adding and locking must take turns.
Row hold(const Transaction& tx, const std::string& cart_id) {
  auto row = tx.query_one("SELECT owner, locked FROM carts WHERE cart_id = $1 FOR UPDATE", cart_id);
  if (!row) fail(404, "not_found");
  return *row;
}

void setup(Router& app) {
  // Why: a new empty cart; 201.
  app.post("/group-carts", 201, [](Cart body) -> Json {
    std::string cart_id = new_id();
    try {
      db.exec("INSERT INTO carts (cart_id, owner, locked) VALUES ($1, $2, FALSE)", cart_id, body.owner);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"cart_id", cart_id}};
  });

  // Why: adds one product, once for each item_key; 201, 404 or 409.
  app.post("/group-carts/{cart_id}/items", 201, [](std::string cart_id, Item body) -> Json {
    try {
      auto tx = db.begin();
      bool locked = hold(tx, cart_id).get<bool>("locked");
      // Why the key first: a repeat of an added item gets its answer also after the lock.
      auto old = tx.query_one("SELECT item_id FROM items WHERE cart_id = $1 AND item_key = $2", cart_id, body.item_key);
      if (old) return {{"item_id", std::to_string(old->get<long long>("item_id"))}};
      if (locked) fail(409, "locked");
      auto row = tx.query_one("INSERT INTO items (cart_id, item_key, person, product_id) VALUES ($1, $2, $3, $4) "
                              "RETURNING item_id", cart_id, body.item_key, body.person, body.product_id);
      tx.commit();
      return {{"item_id", std::to_string(row->get<long long>("item_id"))}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: closes the cart and gives the final count; 200, 403 or 404.
  app.post("/group-carts/{cart_id}/lock", [](std::string cart_id, Lock body) -> Json {
    try {
      auto tx = db.begin();
      if (hold(tx, cart_id).get<std::string>("owner") != body.person) fail(403, "not_owner");
      tx.exec("UPDATE carts SET locked = TRUE WHERE cart_id = $1", cart_id);
      auto count = tx.query_one("SELECT COUNT(*) FROM items WHERE cart_id = $1", cart_id)->get<long long>(0);
      tx.commit();
      return {{"locked", true}, {"item_count", count}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why one read: the lock and the items are seen at the same moment.
  app.get("/group-carts/{cart_id}", [](std::string cart_id) -> Json {
    try {
      // Why a LEFT JOIN: an empty cart still gives one row, and no row means there is no cart.
      auto rows = db.query("SELECT c.locked, i.person, i.product_id FROM carts c "
                           "LEFT JOIN items i ON i.cart_id = c.cart_id "
                           "WHERE c.cart_id = $1 ORDER BY i.item_id", cart_id);
      if (rows.empty()) fail(404, "not_found");
      Json items = Json::array();
      for (const Row& row : rows)
        if (!row["person"].is_null()) items.push_back({{"person", row["person"]}, {"product_id", row["product_id"]}});
      return {{"locked", rows[0].get<bool>("locked")}, {"items", items}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
