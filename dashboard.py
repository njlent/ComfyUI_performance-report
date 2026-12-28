"""
ComfyUI ExecutionTimeReporter Dashboard
Records every run (node timings plus memory, load and disk samples over time), keeps the
latest runs on disk and serves them to the Performance tab in ComfyUI's bottom panel.
"""

import os
import json
import time
import asyncio
import hashlib
import threading
import psutil
from aiohttp import web
import folder_paths
import server
import comfy.model_management as model_management
from .agent_summary import describe_run

try:
    import torch
    CUDA_AVAILABLE = torch.cuda.is_available()
except ImportError:
    CUDA_AVAILABLE = False

# Internal ComfyUI API for step progress (e.g. sampler steps), the dashboard works without it
try:
    from comfy_execution.progress import get_progress_state
except ImportError:
    get_progress_state = None

# Comes with the optional nvidia-ml-py package
try:
    import pynvml
except ImportError:
    pynvml = None

# Newer ComfyUI versions, tells whether models are loaded with dynamic VRAM
try:
    import comfy.memory_management as memory_management
except ImportError:
    memory_management = None

try:
    from comfyui_version import __version__ as COMFYUI_VERSION
except ImportError:
    COMFYUI_VERSION = None

GB = 1024 ** 3
MB = 1024 ** 2
SECTOR_SIZE = 32 * MB  # page size of comfy-aimdo
RUNS_DIR = os.path.join(folder_paths.get_user_directory(), "performance-report", "runs")
# The run that finished last as text. Comfy Agent looks for problems in ComfyUI's log, which points to this file.
LATEST_SUMMARY = os.path.join(folder_paths.get_user_directory(), "performance-report", "latest-run.md")
MAX_RUNS = 200
SAMPLE_INTERVAL = 0.5
# Every this many samples the interval grows by SAMPLE_INTERVAL so long runs stay small on disk
SAMPLES_PER_STEP = 1200
MODEL_INPUTS = ("ckpt_name", "unet_name")

lock = threading.Lock()
live_runs = {}  # {prompt_id: run}, several with ComfyUI's --max-concurrent-workflows
last_run_id = None  # lets the dashboard notice runs that finished between two of its polls
samplers = {}  # {prompt_id: (stop event, thread)}
history = None  # {run_id: summary}, read from RUNS_DIR on first request
process = psutil.Process()


def works(read):
    """Whether a reading is available here, the GPU ones need the optional nvidia-ml-py package (or amdsmi)"""
    try:
        return read() is not None
    except Exception:
        return False


def pcie_rate(device, direction):
    """GB/s over PCIe, measured by the driver over 20 ms"""
    pynvml.nvmlInit()
    handle = pynvml.nvmlDeviceGetHandleByUUID(f"GPU-{torch.cuda.get_device_properties(device).uuid}")
    return round(pynvml.nvmlDeviceGetPcieThroughput(handle, direction) / MB, 2)  # KB/s


# The readings of the GPU as a whole, {name of the sample series: function}
GPU_SENSORS = {name: read for name, read in {
    "vram_used": lambda device: round(torch.cuda.device_memory_used(device) / GB, 3),
    "gpu": lambda device: torch.cuda.utilization(device),
    "gpu_temp": lambda device: torch.cuda.temperature(device),
    "gpu_power": lambda device: round(torch.cuda.power_draw(device) / 1000, 1),  # mW
    "pcie_in": lambda device: pcie_rate(device, pynvml.NVML_PCIE_UTIL_RX_BYTES),
    "pcie_out": lambda device: pcie_rate(device, pynvml.NVML_PCIE_UTIL_TX_BYTES),
}.items() if CUDA_AVAILABLE and works(lambda: read(torch.cuda.current_device()))}
DISK_COUNTERS = works(psutil.disk_io_counters)
# Measured between two samples, so the first sample of a run has no value of its own
RATES = ("cpu", "disk_read", "disk_write")
SERIES = ("vram_used", "vram_process", "gpu", "gpu_temp", "gpu_power", "pcie_in", "pcie_out", "ram", "ram_system") + RATES


def cuda_used_gb(device):
    free, total = torch.cuda.mem_get_info(device)
    return (total - free) / GB


# In use before ComfyUI loads anything. On Windows CUDA only counts this process plus a constant, elsewhere it counts all programs.
VRAM_AT_START = cuda_used_gb(torch.cuda.current_device()) - torch.cuda.memory_reserved() / GB if CUDA_AVAILABLE else 0


def model_label(prompt):
    """Name of the first checkpoint or diffusion model the prompt loads, used to tell runs apart"""
    for node in prompt.values():
        for name in MODEL_INPUTS:
            value = node.get("inputs", {}).get(name)
            if isinstance(value, str):
                return os.path.splitext(value.replace("\\", "/").rsplit("/", 1)[-1])[0]
    return None


def start_run(prompt_id, prompt):
    started_at = time.time()
    device = torch.cuda.current_device() if CUDA_AVAILABLE else None
    signature = ",".join(sorted(f"{node_id}:{node.get('class_type')}" for node_id, node in prompt.items()))
    run = {
        "id": time.strftime("%Y%m%d-%H%M%S", time.localtime(started_at)) + "-" + hashlib.sha1(str(prompt_id).encode()).hexdigest()[:8],
        "prompt_id": prompt_id,
        "status": "running",
        "started_at": started_at,
        "duration": 0.0,
        "label": model_label(prompt),
        "workflow_hash": hashlib.sha1(signature.encode()).hexdigest()[:12],
        "node_total": len(prompt),
        "vram_total_gb": torch.cuda.mem_get_info(device)[1] / GB if device is not None else None,
        "ram_total_gb": psutil.virtual_memory().total / GB,
        "gpu_name": torch.cuda.get_device_name(device) if device is not None else None,
        "dynamic_vram": getattr(memory_management, "aimdo_enabled", False),
        "comfyui_version": COMFYUI_VERSION,
        "current_node": None,
        "nodes": {},
        "samples": {name: [] for name in ("t",) + SERIES},
        "models": [],
    }
    with lock:
        live_runs[prompt_id] = run

    stop = threading.Event()
    thread = threading.Thread(target=run_sampler, args=(run, stop, device), name="performance-report-sampler", daemon=True)
    thread.start()
    samplers[prompt_id] = (stop, thread)


def disk_bytes():
    """Bytes read from and written to all disks since the system started"""
    if not DISK_COUNTERS:
        return None
    counters = psutil.disk_io_counters()
    return counters.read_bytes, counters.write_bytes


def node_started(prompt_id, unique_id, class_type, title, start_time):
    disk = disk_bytes()
    with lock:
        run = live_runs.get(prompt_id)
        if run is not None:
            run["current_node"] = {"id": unique_id, "class_type": class_type, "title": title, "start": round(start_time - run["started_at"], 3), "disk_start": disk and disk[0]}


def node_finished(prompt_id, unique_id, class_type, title, entry):
    disk = disk_bytes()
    with lock:
        run = live_runs.get(prompt_id)
        if run is None:
            return
        current = run["current_node"]
        disk_read = (disk[0] - current["disk_start"]) / GB if disk and current else None
        memory = entry["memory_stats"]
        vram_peak = (memory["peak_gpu"] or {}).get("peak_allocated_gb")
        node = run["nodes"].get(unique_id)
        if node is None:
            run["nodes"][unique_id] = {
                "id": unique_id,
                "class_type": class_type,
                "title": title,
                "order": len(run["nodes"]) + 1,
                "start": round(entry["start_time"] - run["started_at"], 3),
                "duration": entry["duration"],
                "vram_peak_gb": vram_peak,
                "vram_delta_gb": memory["gpu_allocated_delta_gb"],
                "ram_delta_gb": memory["system_rss_delta_gb"],
                "disk_read_gb": disk_read,
            }
        else:
            # Async and expanding nodes run again once their results are ready
            node["duration"] += entry["duration"]
            if vram_peak is not None:
                node["vram_peak_gb"] = max(node["vram_peak_gb"] or 0, vram_peak)
            for key, delta in (("vram_delta_gb", memory["gpu_allocated_delta_gb"]), ("ram_delta_gb", memory["system_rss_delta_gb"]), ("disk_read_gb", disk_read)):
                if delta is not None:
                    node[key] = (node[key] or 0) + delta
        run["current_node"] = None


def finish_run(prompt_id, status):
    global last_run_id
    stop_sampler(prompt_id)
    with lock:
        run = live_runs.pop(prompt_id, None)
    if run is None:
        return
    run["status"] = status
    run["duration"] = time.time() - run["started_at"]
    run["current_node"] = None
    run["nodes"] = sorted(run["nodes"].values(), key=lambda node: node["start"])
    save_run(run)
    last_run_id = run["id"]
    with open(LATEST_SUMMARY, "w", encoding="utf-8") as f:
        f.write(summary_text(run))
    print(f"[ExecutionTimeReporter] Where this run spent its time and memory: {LATEST_SUMMARY}")


def read_gpu(device):
    # Never ask PyTorch's allocator from this thread. With dynamic VRAM, aimdo calls into Python while holding the
    # allocator's lock, so waiting for that lock here would deadlock ComfyUI.
    values = {name: read(device) for name, read in GPU_SENSORS.items()}
    used = cuda_used_gb(device)
    values["vram_process"] = round(max(used - VRAM_AT_START, 0), 3)
    if "vram_used" not in values:
        values["vram_used"] = values["vram_process"] if os.name == "nt" else round(used, 3)
    return values


def model_file(patcher):
    """Name of the file a model was loaded from, None when its loader doesn't tell"""
    init = getattr(patcher, "cached_patcher_init", None)
    path = init[1][0] if init and init[1] else None
    if isinstance(path, (list, tuple)) and path:
        path = path[0]
    return os.path.splitext(os.path.basename(path))[0] if isinstance(path, str) else None


def read_sectors(patcher):
    """State of every sector of a model loaded with dynamic VRAM as [state, count, state, count, ...]. 0 is offloaded, 1 is in VRAM, 2 is in VRAM and in use."""
    vbar = patcher.model.dynamic_vbars.get(patcher.load_device)
    if vbar is None:
        return []
    runs = []
    # The table is several times larger than the model, only the start of it is used
    for flags in vbar.get_residency()[:-(-vbar.offset // SECTOR_SIZE)]:
        state = 2 if flags & 2 else flags & 1
        if runs and runs[-2] == state:
            runs[-1] += 1
        else:
            runs += [state, 1]
    return runs


def read_models():
    """The models ComfyUI manages on the GPU by id, sizes in GB"""
    models = {}
    for loaded in list(model_management.current_loaded_models):
        # The prompt thread loads and frees models meanwhile, one that is going away is left out
        try:
            patcher = loaded.model
            if patcher is None or model_management.is_device_cpu(loaded.device):
                continue
            model = patcher.model
            # ComfyUI frees the VRAM tables of these while they are in use, reading them from this thread could crash it
            if getattr(model, "comfy_writable", False) or hasattr(model, "get_dynamic_vram__modules"):
                continue
            dynamic = hasattr(patcher, "is_dynamic") and patcher.is_dynamic()
            size = patcher.model_size()
            # Dynamic VRAM loads whole sectors, which can add up to more than the model
            in_vram = min(patcher.loaded_size(), size)
            # Without it, the part that isn't in VRAM stays in RAM. With it, weights are read from disk and copied to RAM as needed.
            in_ram = min(patcher.loaded_ram_size(), size) if dynamic else size - in_vram
            models[id(model)] = {
                "file": model_file(patcher),
                "class_name": type(model).__name__,
                "size_gb": round(size / GB, 3),
                "loaded": round(in_vram / GB, 3),
                "ram": round(in_ram / GB, 3),
                "sectors": read_sectors(patcher) if dynamic else [],
            }
        except Exception:
            continue
    return models


def record_models(run, models):
    """Adds one sample to every model of the run, 0 for the ones that aren't loaded. Call before the sample's time is added."""
    index = len(run["samples"]["t"])
    known = {model["id"]: model for model in run["models"]}
    for model_id, reading in models.items():
        if model_id not in known or known[model_id]["class_name"] != reading["class_name"]:
            known[model_id] = {"id": model_id, "file": reading["file"], "class_name": reading["class_name"], "size_gb": reading["size_gb"], "loaded": [0] * index, "ram": [0] * index, "sectors": []}
            run["models"].append(known[model_id])
    for model in run["models"]:
        reading = models.get(model["id"]) if known[model["id"]] is model else None
        model["loaded"].append(reading["loaded"] if reading else 0)
        model["ram"].append(reading["ram"] if reading else 0)
        # Only the samples where something changed, as [sample index, sectors]
        sectors = reading["sectors"] if reading else []
        if sectors != (model["sectors"][-1][1] if model["sectors"] else []):
            model["sectors"].append([index, sectors])


def sample(run, device, last):
    """Adds a sample to the run. last is the previous reading the disk rates are measured from."""
    now = time.time()
    values = read_gpu(device) if device is not None else {}
    models = read_models() if device is not None else {}
    memory = psutil.virtual_memory()
    values["ram"] = round(process.memory_info().rss / GB, 3)
    values["ram_system"] = round((memory.total - memory.available) / GB, 3)
    cpu = psutil.cpu_percent(None)
    disk = disk_bytes()

    with lock:
        samples = run["samples"]
        count = len(samples["t"])
        if count:
            elapsed = now - last["time"]
            # Two readings right after each other are too close to measure anything
            if elapsed < 0.05 and count > 1:
                values.update({name: samples[name][-1] for name in RATES})
            else:
                values["cpu"] = cpu
                if disk:
                    values["disk_read"], values["disk_write"] = (round((after - before) / MB / max(elapsed, 0.001), 1) for before, after in zip(last["disk"], disk))
            if count == 1:
                for name in RATES:
                    samples[name][0] = values.get(name)
        record_models(run, models)
        samples["t"].append(round(now - run["started_at"], 3))
        for name in SERIES:
            samples[name].append(values.get(name))
        last.update(time=now, disk=disk)
        return count + 1


def run_sampler(run, stop, device):
    last = {}
    count = sample(run, device, last)
    while not stop.wait(SAMPLE_INTERVAL * (1 + count // SAMPLES_PER_STEP)):
        count = sample(run, device, last)
    sample(run, device, last)


def stop_sampler(prompt_id):
    if prompt_id in samplers:
        stop, thread = samplers.pop(prompt_id)
        stop.set()
        thread.join(timeout=5)


def summarize(run):
    nodes = run["nodes"]
    slowest = max(nodes, key=lambda node: node["duration"], default=None)
    samples = run["samples"]
    return {
        "id": run["id"],
        "status": run["status"],
        "started_at": run["started_at"],
        "duration": run["duration"],
        "label": run["label"],
        "workflow_hash": run["workflow_hash"],
        "nodes_executed": len(nodes),
        "node_total": run["node_total"],
        "peak_vram_gb": max((v for v in samples["vram_used"] if v is not None), default=None),
        "peak_ram_gb": max(samples["ram"], default=None),
        "slowest": {"title": slowest["title"], "duration": slowest["duration"]} if slowest else None,
    }


def save_run(run):
    os.makedirs(RUNS_DIR, exist_ok=True)
    with open(os.path.join(RUNS_DIR, run["id"] + ".json"), "w", encoding="utf-8") as f:
        json.dump(run, f)

    # Run ids start with their timestamp, so sorting by name puts the oldest first
    names = sorted(name for name in os.listdir(RUNS_DIR) if name.endswith(".json"))
    removed = names[:-MAX_RUNS]
    for name in removed:
        os.remove(os.path.join(RUNS_DIR, name))

    with lock:
        if history is not None:
            history[run["id"]] = summarize(run)
            for name in removed:
                history.pop(name[:-5], None)


def read_history():
    runs = {}
    if not os.path.isdir(RUNS_DIR):
        return runs
    for name in os.listdir(RUNS_DIR):
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(RUNS_DIR, name), encoding="utf-8") as f:
                runs[name[:-5]] = summarize(json.load(f))
        except (OSError, ValueError, KeyError) as e:
            print(f"[ExecutionTimeReporter] Skipping unreadable run file {name}: {e}")
    return runs


def list_runs():
    global history
    if history is None:
        runs = read_history()
        with lock:
            if history is None:
                history = runs
    with lock:
        return sorted(history.values(), key=lambda run: run["started_at"], reverse=True)


def load_run(run_id):
    list_runs()
    # Only ids read from RUNS_DIR are turned into paths
    if run_id not in history:
        return None
    with open(os.path.join(RUNS_DIR, run_id + ".json"), encoding="utf-8") as f:
        return json.load(f)


def summary_text(run):
    earlier = (other for other in list_runs() if other["workflow_hash"] == run["workflow_hash"] and other["status"] == "success" and other["started_at"] < run["started_at"])
    return describe_run(run, next(earlier, None))


def load_summary(run_id):
    run = load_run(run_id)
    return summary_text(run) if run is not None else None


def live_json():
    with lock:
        runs = []
        for live_run in live_runs.values():
            run = dict(live_run, nodes=sorted(live_run["nodes"].values(), key=lambda node: node["start"]), duration=time.time() - live_run["started_at"])
            current = live_run["current_node"]
            if current is not None:
                run["current_node"] = dict(current, progress=node_progress(run["prompt_id"], current["id"]))
            runs.append(run)
        runs.sort(key=lambda run: run["started_at"], reverse=True)
        return json.dumps({"runs": runs, "last_run": last_run_id})


def node_progress(prompt_id, unique_id):
    if get_progress_state is None:
        return None
    try:
        registry = get_progress_state()
        if registry.prompt_id != prompt_id:
            return None
        state = registry.nodes.get(unique_id)
        return {"value": state["value"], "max": state["max"]} if state is not None else None
    except Exception:  # the registry's layout is internal and may change
        return None


routes = server.PromptServer.instance.routes


@routes.get("/performance-report/live")
async def get_live(request):
    return web.Response(text=live_json(), content_type="application/json")


@routes.get("/performance-report/runs")
async def get_runs(request):
    return web.json_response({"runs": await asyncio.to_thread(list_runs)})


@routes.get("/performance-report/runs/{run_id}")
async def get_run(request):
    run = await asyncio.to_thread(load_run, request.match_info["run_id"])
    if run is None:
        raise web.HTTPNotFound()
    return web.json_response(run)


@routes.get("/performance-report/runs/{run_id}/summary")
async def get_summary(request):
    text = await asyncio.to_thread(load_summary, request.match_info["run_id"])
    if text is None:
        raise web.HTTPNotFound()
    return web.Response(text=text)
