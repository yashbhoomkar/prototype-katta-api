// page_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; every write locks the site's row; the live page is kept in a cache.
// Why only HTTP here: routes, bodies and status codes; the rules and the queries are in sites.h.
#include <limits>

#include "katta.h"
#include "sites.h"
using namespace katta;

// Why made here: one client for each copy of the server, handed to the only struct that uses them.
SiteStore store{Sql("page_db"), Redis("page_cache")};
SiteService service{store};
// Why this number: the largest 32-bit integer; no version ever gets near it, and a larger one must not reach the store.
constexpr long long MAX_VERSION = std::numeric_limits<std::int32_t>::max();

// Why structs: the bodies are declared with their limits; the front door has already checked them.
struct Draft {
  std::vector<Json> blocks;
  long long based_on;
  static auto fields() {
    return std::tuple(field("blocks", &Draft::blocks), field("based_on", &Draft::based_on).min(0));
  }
};

struct Publish {
  long long draft_version;
  static auto fields() { return std::tuple(field("draft_version", &Publish::draft_version)); }
};

struct Restore {
  long long page_version;
  static auto fields() { return std::tuple(field("page_version", &Restore::page_version)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

void setup(Router& app) {
  // Why: saved only if nobody saved since based_on; 200 or 409.
  app.put("/sites/{site_id}/draft", [](std::string site_id, Draft body) -> Json {
    if (!blocks_ok(body.blocks)) fail(422, "invalid_blocks");
    // Why before the store: no draft has such a version.
    if (body.based_on >= MAX_VERSION) fail(409, "draft_changed");
    try {
      return {{"draft_version", service.save_draft(site_id, body.blocks, body.based_on)}};
    } catch (const DraftChanged&) {
      fail(409, "draft_changed");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: the draft the editor saw becomes a new page version; 201, 404 or 409.
  app.post("/sites/{site_id}/publish", 201, [](std::string site_id, Publish body) -> Json {
    try {
      return {{"page_version", service.publish(site_id, body.draft_version)}};
    } catch (const NotFound&) {
      fail(404, "not_found");
    } catch (const DraftChanged&) {
      fail(409, "draft_changed");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: an old version is copied as the newest; 201 or 404.
  app.post("/sites/{site_id}/restore", 201, [](std::string site_id, Restore body) -> Json {
    // Why before the store: no page has such a version.
    if (body.page_version < 1 || body.page_version > MAX_VERSION) fail(404, "not_found");
    try {
      return {{"page_version", service.restore(site_id, body.page_version)}};
    } catch (const NotFound&) {
      fail(404, "not_found");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: customers see the live page; 200 or 404.
  app.get("/sites/{site_id}/page", [](std::string site_id) -> Json {
    std::optional<Json> page;
    try {
      page = service.page(site_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!page) fail(404, "not_found");
    return *page;
  });
}
