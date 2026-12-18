cmake_minimum_required(VERSION 3.18)
project(cescacs_cuda_evaluator LANGUAGES CXX CUDA)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CUDA_STANDARD 17)

# Default: native SASS for GTX 1060 (sm_61) + embedded PTX (compute_61)
# for automatic JIT execution on newer NVIDIA GPUs.
# After upgrading your GPU, reconfigure with:
#   cmake -S cuda -B cuda/build -DCMAKE_CUDA_ARCHITECTURES=native
if(NOT DEFINED CMAKE_CUDA_ARCHITECTURES)
  set(CMAKE_CUDA_ARCHITECTURES "61-real;61-virtual" CACHE STRING "Target CUDA SM architectures")
endif()

add_executable(cescacs_cuda_server
  cescacs_eval.cu
  cescacs_cuda_server.cpp
)

target_compile_options(cescacs_cuda_server PRIVATE
  $<$<COMPILE_LANGUAGE:CUDA>:-O3>
  $<$<COMPILE_LANGUAGE:CXX>:-O3>
)

target_link_libraries(cescacs_cuda_server PRIVATE pthread)
