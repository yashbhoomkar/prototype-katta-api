// folder_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): making and deleting lock nothing, so an entry can be made in a folder that is being deleted.
// Why only HTTP here: routes, bodies and status codes; the rules and the queries are in folders.h.
#include "folders.h"
#include "katta.h"
using namespace katta;

// Why made here: one client for each copy of the server, handed to the only struct that uses it.
EntryStore store{Sql("folder_db")};
FolderService service{store};
// Why 100: the page size of the problem.
constexpr std::size_t PAGE = 100;

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why any object: the bodies have no declared fields. A value that is missing or no text is still read as a text.
using Body = std::map<std::string, Json>;

std::string text(const Body& body, const std::string& key) {
  auto found = body.find(key);
  if (found == body.end() || found->second.is_null()) return "None";
  return found->second.is_string() ? found->second.get<std::string>() : found->second.dump();
}

// Why a struct: the query value of a list, with its default.
struct Page {
  std::string after;
  static auto fields() { return std::tuple(field("after", &Page::after).or_else("start")); }
};

void setup(Router& app) {
  // Why 409: the folder has this name already.
  app.post("/folders/{folder_id}/entries", 201, [](std::string folder_id, Body body) -> Json {
    auto kind = text(body, "kind");
    if (kind != "file" && kind != "folder") fail(400, "invalid_kind");
    try {
      return {{"entry_id", service.create(folder_id, text(body, "name"), kind)}};
    } catch (const NotFound&) {
      fail(404, "not_found");
    } catch (const UniqueViolation&) {
      fail(409, "name_taken");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why a cursor of the last name: the next page starts right after it.
  app.get("/folders/{folder_id}/entries", [](std::string folder_id, Query<Page> query) -> Json {
    // Why a dot in front of the name: no name can then be mistaken for "start".
    std::optional<std::string> last;
    if (query->after.starts_with(".")) last = query->after.substr(1);
    std::vector<Entry> rows;
    try {
      // Why one more than a page: it tells whether an entry follows.
      rows = service.list_page(folder_id, last, PAGE + 1);
    } catch (const NotFound&) {
      fail(404, "not_found");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    Json entries = Json::array();
    for (std::size_t i = 0; i < rows.size() && i < PAGE; ++i) {
      entries.push_back({{"entry_id", rows[i].id}, {"name", rows[i].name}});
    }
    std::string next = rows.size() > PAGE ? "." + rows[PAGE - 1].name : "end";
    return {{"entries", entries}, {"next", next}};
  });

  // Why: puts an entry into another folder under a name; 200, 404 or 409.
  app.patch("/entries/{entry_id}", [](std::string entry_id, Body body) -> Json {
    try {
      return {{"path", service.move(entry_id, text(body, "folder_id"), text(body, "name"))}};
    } catch (const NotFound&) {
      fail(404, "not_found");
    } catch (const IntoItself&) {
      fail(409, "into_itself");
    } catch (const UniqueViolation&) {
      fail(409, "name_taken");
    } catch (const TooBusy&) {
      fail(503, "unavailable");
    }
  });

  // Why: the entry and everything below it go; 200 or 404.
  app.del("/entries/{entry_id}", [](std::string entry_id) -> Json {
    try {
      return {{"deleted_count", service.remove(entry_id)}};
    } catch (const NotFound&) {
      fail(404, "not_found");
    } catch (const TooBusy&) {
      fail(503, "unavailable");
    }
  });
}
