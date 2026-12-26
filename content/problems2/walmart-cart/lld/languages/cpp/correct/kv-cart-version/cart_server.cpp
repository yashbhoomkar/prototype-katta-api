// cart_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): a key-value table; one item for each cart, written only if nobody changed it since it was read.
#include <functional>

#include "katta.h"
using namespace katta;

Kv table("carts");
// Why: the limits the problem sets.
constexpr std::size_t MAX_PRODUCTS = 30;
constexpr int MAX_COUNT = 20;
// Why 8: two or three devices change one cart at a time; a loop without an end could never answer.
constexpr int MAX_TRIES = 8;

// Product id to its count.
using Products = std::map<std::string, int>;

// Why a struct: the body is declared with its field; the front door has already checked its type.
struct Item {
  long long count;
  static auto fields() { return std::tuple(field("count", &Item::count)); }
};

// What one cart holds; version 0 is a cart that was never saved.
struct Cart {
  Products products;
  long long version = 0;
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The products of the cart and its version.
Cart read(const std::string& customer_id) {
  auto item = table.get({{"customer_id", customer_id}}, {.consistent = true});
  if (!item) return {};
  return {item->at("products").get<Products>(), item->at("version").get<long long>()};
}

// True if saved. Why the condition: another device may have changed the cart after our read. Why only a failed
// condition is a "no": any other error means that we do not know what happened.
bool write(const std::string& customer_id, const Products& products, long long version) {
  Json item = {{"customer_id", customer_id}, {"products", products}, {"version", version + 1}};
  try {
    if (version == 0) {
      table.put(item, {.condition = "attribute_not_exists(customer_id)"});
    } else {
      table.put(item, {.condition = "version = :v", .values = {{":v", version}}});
    }
    return true;
  } catch (const ConditionFailed&) {
    return false;
  }
}

// Reads, edits and writes the cart until nobody was in between. `edit` may refuse with fail().
void change(const std::string& customer_id, const std::function<void(Products&)>& edit) {
  try {
    for (int attempt = 0; attempt < MAX_TRIES; ++attempt) {
      auto cart = read(customer_id);
      edit(cart.products);
      if (write(customer_id, cart.products, cart.version)) return;
    }
  } catch (const KvError&) {
    // Why nothing here: the table did not answer, which is the same 503 as too many tries
  }
  fail(503, "unavailable");
}

void setup(Router& app) {
  // Why: puts a product in or changes its count; 200, 400 or 409.
  app.put("/carts/{customer_id}/items/{product_id}",
          [](std::string customer_id, std::string product_id, Item body) -> Json {
    if (body.count < 1 || body.count > MAX_COUNT) fail(400, "invalid_count");
    change(customer_id, [&](Products& products) {
      if (!products.contains(product_id) && products.size() >= MAX_PRODUCTS) fail(409, "cart_full");
      products[product_id] = static_cast<int>(body.count);
    });
    return {{"product_id", product_id}, {"count", body.count}};
  });

  // Why erase: taking out what is not there gives the same answer.
  app.del("/carts/{customer_id}/items/{product_id}", [](std::string customer_id, std::string product_id) -> Json {
    change(customer_id, [&](Products& products) { products.erase(product_id); });
    return {{"removed", true}};
  });

  // Why one read: the cart is one item. A map lists the products in the order of their ids.
  app.get("/carts/{customer_id}", [](std::string customer_id) -> Json {
    Json items = Json::array();
    try {
      for (const auto& [product_id, count] : read(customer_id).products) {
        items.push_back({{"product_id", product_id}, {"count", count}});
      }
    } catch (const KvError&) {
      fail(503, "unavailable");
    }
    return {{"items", items}};
  });
}
