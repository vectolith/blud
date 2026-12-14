// Stage 1 of the on-device engine: a program that only builds if blud.cpp's
// headers and archive really fit together, and that only passes if the API the
// mobile module will call behaves. The Native engine workflow builds it twice,
// once with the runner's own compiler and once per Android ABI against the
// cross-built libblud.a. The Android copies are linked, not run: a phone runs
// them, and a missing symbol fails the run at link time instead.
#include <blud/blud.hpp>

#include <cstdlib>
#include <iostream>
#include <string>
#include <string_view>

namespace {

int failures = 0;

void check(bool condition, const char* what) {
    if (condition) {
        std::cout << "ok   " << what << std::endl;
        return;
    }
    std::cout << "FAIL " << what << std::endl;
    ++failures;
}

blud::ToolDefinition make_tool(const std::string& name) {
    blud::ToolDefinition definition;
    definition.name = name;
    definition.description = "stage 1 smoke tool";
    definition.requires_approval = true;
    definition.parameters_schema = R"({"type":"object","properties":{}})";
    definition.execute = [](const std::string& arguments) {
        return blud::Result<std::string>::success(arguments);
    };
    return definition;
}

// A provider with no model behind it: enough to prove the interface and its
// vtable link, and never asked to generate.
class UnusedProvider final : public blud::ModelProvider {
public:
    std::string_view name() const noexcept override { return "stage1-unused"; }
    blud::Result<blud::GenerationResponse> generate(const blud::GenerationRequest&) override {
        return blud::Result<blud::GenerationResponse>::failure("unused", "no model in the stage 1 build");
    }
};

} // namespace

int main() {
    blud::ToolRegistry registry;
    check(static_cast<bool>(registry.add(make_tool("search_files"))), "ToolRegistry::add");
    check(registry.size() == 1, "ToolRegistry::size");
    check(registry.find("search_files") != nullptr, "ToolRegistry::find finds the tool");
    check(registry.find("missing") == nullptr, "ToolRegistry::find does not invent one");
    const auto described = registry.describe();
    check(!described.empty() && described.front().name == "search_files", "ToolRegistry::describe");

    const auto parsed = blud::parse_tool_output(
        R"(before <blud:tool name="search_files">{"path":"docs"}</blud:tool> after)");
    check(parsed.tool_calls.size() == 1, "parse_tool_output finds one call");
    check(!parsed.tool_calls.empty() && parsed.tool_calls.front().name == "search_files",
          "parse_tool_output carries the tool name");
    const auto plain = blud::parse_tool_output("no tool block here");
    check(plain.tool_calls.empty(), "plain text is not a tool call");

    blud::Runtime runtime({.instance_name = "stage1-smoke"});
    check(runtime.start(), "Runtime::start");
    check(runtime.state() == blud::RuntimeState::running, "Runtime::state is running");
    runtime.stop();
    check(runtime.state() == blud::RuntimeState::stopped, "Runtime::stop returns to stopped");

    blud::DenyAllUnapproved policy;
    check(!policy.authorize(make_tool("needs-approval"), blud::ToolCall{}),
          "the default policy refuses a tool that needs approval");

    UnusedProvider provider;
    check(provider.name() == "stage1-unused", "a ModelProvider subclass compiles and links");

    if (failures == 0) {
        std::cout << "stage 1 smoke: all checks passed" << std::endl;
        return EXIT_SUCCESS;
    }
    std::cout << "stage 1 smoke: " << failures << " check(s) failed" << std::endl;
    return EXIT_FAILURE;
}
