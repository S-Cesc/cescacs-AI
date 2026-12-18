NVCC ?= nvcc
CXX  ?= g++

# Default targets NVIDIA GTX 1060 (Pascal sm_61) AND embeds compute_61 PTX
# so the same binary runs natively on GTX 1060 and JIT-compiles automatically
# on newer GPUs (Turing/Ampere/Ada/Blackwell) without recompiling.
# To optimize natively after a GPU upgrade, run:
#   make clean && make GPU_ARCH=native   (or GPU_ARCH=86 / 89)
GPU_ARCH ?= 61
ifeq ($(GPU_ARCH),native)
CUDA_GENCODE ?= -arch=native
else
CUDA_GENCODE ?= -gencode arch=compute_$(GPU_ARCH),code=sm_$(GPU_ARCH) -gencode arch=compute_$(GPU_ARCH),code=compute_$(GPU_ARCH)
endif

CXXFLAGS = -O3 -std=c++17
TARGET = cescacs_cuda_server

all: $(TARGET)

cescacs_eval.o: cescacs_eval.cu cescacs_soa.h
	$(NVCC) $(CXXFLAGS) $(CUDA_GENCODE) -c cescacs_eval.cu -o cescacs_eval.o

cescacs_cuda_server.o: cescacs_cuda_server.cpp cescacs_soa.h
	$(CXX) $(CXXFLAGS) -c cescacs_cuda_server.cpp -o cescacs_cuda_server.o

$(TARGET): cescacs_eval.o cescacs_cuda_server.o
	$(NVCC) $(CXXFLAGS) cescacs_eval.o cescacs_cuda_server.o -o $(TARGET) -lpthread

clean:
	rm -f *.o $(TARGET)
