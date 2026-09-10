cmake_minimum_required(VERSION 3.20)
project(vtuber_backend CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(MSVC)
  add_compile_options(/utf-8)
endif()

find_package(Threads REQUIRED)

set(VTUBER_THIRD_PARTY_DIR "" CACHE PATH "Path to vendored third-party headers")

if(VTUBER_THIRD_PARTY_DIR)
  set(VTUBER_JSON_INCLUDE "${VTUBER_THIRD_PARTY_DIR}/json-3.11.3/single_include")
  set(VTUBER_HTTPLIB_INCLUDE "${VTUBER_THIRD_PARTY_DIR}/cpp-httplib-0.15.3")
  set(VTUBER_WEBSOCKETPP_INCLUDE "${VTUBER_THIRD_PARTY_DIR}/websocketpp-0.8.2")
  set(VTUBER_ASIO_INCLUDE "${VTUBER_THIRD_PARTY_DIR}/asio-asio-1-30-2/asio/include")
else()
  include(FetchContent)
  find_package(Boost REQUIRED COMPONENTS system)
  find_package(OpenSSL REQUIRED)

  FetchContent_Declare(
    nlohmann_json
    GIT_REPOSITORY https://github.com/nlohmann/json.git
    GIT_TAG v3.11.3
  )

  FetchContent_Declare(
    cpp_httplib
    GIT_REPOSITORY https://github.com/yhirose/cpp-httplib.git
    GIT_TAG v0.15.3
  )

  FetchContent_Declare(
    websocketpp
    GIT_REPOSITORY https://github.com/zaphoyd/websocketpp.git
    GIT_TAG 0.8.2
    # GCC 11+ 拒绝构造/析构函数名的 template-id 写法（websocketpp 0.8.2 后未再发版）；
    # 零反斜杠写法（反向引用经 ExternalProject 序列化会变成非法 CJK 转义）：
    # 仅当模板名紧跟 "(" 时替换（成员声明），参数类型与基类初始化 endpoint<...>(...) 天然不匹配
    PATCH_COMMAND sed -i
      -e "s/~basic<concurrency,names>/~basic/"
      -e "s/basic<concurrency,names>(/basic(/g"
      -e "s/~syslog<concurrency,names>/~syslog/"
      -e "s/syslog<concurrency,names>(/syslog(/g"
      -e "s/~server<config>/~server/"
      -e "s/server<config>(/server(/g"
      -e "s/~endpoint<connection,config>/~endpoint/"
      websocketpp/logger/basic.hpp
      websocketpp/logger/syslog.hpp
      websocketpp/roles/server_endpoint.hpp
      websocketpp/endpoint.hpp
  )

  FetchContent_MakeAvailable(nlohmann_json cpp_httplib websocketpp)

  # websocketpp 0.8.2 的上游 CMakeLists 是纯安装脚本，不定义任何库目标；
  # 这里的 websocketpp::websocketpp 由 vendored 路径的惯例而来，FetchContent 路径需自建
  # （头文件库标准做法：INTERFACE 目标 + 命名空间别名；Boost/OpenSSL 由下方主目标直接链接）
  if(NOT TARGET websocketpp::websocketpp)
    add_library(websocketpp_headers INTERFACE)
    target_include_directories(websocketpp_headers INTERFACE ${websocketpp_SOURCE_DIR})
    add_library(websocketpp::websocketpp ALIAS websocketpp_headers)
  endif()
endif()

add_executable(vtuber_backend
  src/main.cpp
  src/backend_context.cpp
  src/config.cpp
  src/display_controller.cpp
  src/event_state.cpp
  src/jsonrpc_handler.cpp
  src/live2d_controller.cpp
  src/llm_client.cpp
  src/music_controller.cpp
  src/output_router.cpp
  src/server.cpp
  src/audio_player.cpp
  src/tool_registry.cpp
  src/trigger_engine.cpp
  src/tts_client.cpp
)

enable_testing()
add_executable(music_controller_test tests/music_controller_test.cpp src/music_controller.cpp)
target_include_directories(music_controller_test PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}/src
)
if(VTUBER_THIRD_PARTY_DIR)
  target_include_directories(music_controller_test PRIVATE ${VTUBER_JSON_INCLUDE})
else()
  target_link_libraries(music_controller_test PRIVATE nlohmann_json::nlohmann_json)
endif()
add_test(NAME music_controller_test COMMAND music_controller_test)

add_executable(event_state_test tests/event_state_test.cpp src/event_state.cpp)
target_include_directories(event_state_test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
if(VTUBER_THIRD_PARTY_DIR)
  target_include_directories(event_state_test PRIVATE ${VTUBER_JSON_INCLUDE})
else()
  target_link_libraries(event_state_test PRIVATE nlohmann_json::nlohmann_json)
endif()
add_test(NAME event_state_test COMMAND event_state_test)

add_executable(trigger_engine_test tests/trigger_engine_test.cpp src/trigger_engine.cpp src/event_state.cpp)
target_include_directories(trigger_engine_test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
target_link_libraries(trigger_engine_test PRIVATE Threads::Threads)
if(VTUBER_THIRD_PARTY_DIR)
  target_include_directories(trigger_engine_test PRIVATE ${VTUBER_JSON_INCLUDE})
else()
  target_link_libraries(trigger_engine_test PRIVATE nlohmann_json::nlohmann_json)
endif()
add_test(NAME trigger_engine_test COMMAND trigger_engine_test)

target_include_directories(vtuber_backend PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}/src
)

if(VTUBER_THIRD_PARTY_DIR)
  target_include_directories(vtuber_backend PRIVATE
    ${VTUBER_JSON_INCLUDE}
    ${VTUBER_HTTPLIB_INCLUDE}
    ${VTUBER_WEBSOCKETPP_INCLUDE}
    ${VTUBER_ASIO_INCLUDE}
  )
  target_compile_definitions(vtuber_backend PRIVATE
    ASIO_STANDALONE
    _WEBSOCKETPP_CPP11_STL_
    _WEBSOCKETPP_CPP11_THREAD_
  )
  target_link_libraries(vtuber_backend PRIVATE Threads::Threads)
else()
  target_include_directories(vtuber_backend PRIVATE ${Boost_INCLUDE_DIRS})
  target_compile_definitions(vtuber_backend PRIVATE CPPHTTPLIB_OPENSSL_SUPPORT)
  target_link_libraries(vtuber_backend PRIVATE
    nlohmann_json::nlohmann_json
    httplib::httplib
    websocketpp::websocketpp
    Boost::system
    OpenSSL::SSL
    OpenSSL::Crypto
    Threads::Threads
  )
endif()

if(WIN32)
  target_link_libraries(vtuber_backend PRIVATE ws2_32)
endif()

install(TARGETS vtuber_backend RUNTIME DESTINATION bin)
install(DIRECTORY config DESTINATION .)
