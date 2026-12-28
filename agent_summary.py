"""
Describes a recorded run as text for Comfy Agent and other AI assistants.

ComfyUI's agent sees whether a job worked and how much memory is free right now, but not where a run spent its time and memory.
"""

TOP_NODES = 8
LONG_NODE_SHARE = 0.1  # part of the run a node has to take before it is worth a remark
LONG_NODE_SECONDS = 1


def average(values):
    values = [value for value in values if value is not None]
    return sum(values) / len(values) if values else None


def highest(values):
    return max((value for value in values if value is not None), default=None)


def one_line(text):
    return " ".join(str(text).split())


def model_name(model):
    return one_line(f"{model['file']} ({model['class_name']})" if model["file"] else model["class_name"])


def samples_during(run, node):
    end = node["start"] + node["duration"]
    return [i for i, t in enumerate(run["samples"]["t"]) if node["start"] <= t <= end]


def describe_node(run, node):
    samples = run["samples"]
    during = samples_during(run, node)
    facts = [f"{node['duration']:.2f} s", f"{node['duration'] / max(run['duration'], 0.001):.0%} of the run"]
    if node["vram_peak_gb"] is not None:
        facts.append(f"PyTorch VRAM peak {node['vram_peak_gb']:.2f} GB")
    for name, text in (("gpu", "GPU load {:.0f}%"), ("cpu", "system CPU load {:.0f}%"), ("pcie_in", "PCIe to GPU {:.1f} GB/s")):
        value = average(samples[name][i] for i in during) if name in samples else None
        if value is not None:
            facts.append(text.format(value))
    if (node.get("disk_read_gb") or 0) >= 0.05:
        facts.append(f"{node['disk_read_gb']:.2f} GB read from disk")
    return f"- #{node['id']} {one_line(node['title'])} ({one_line(node['class_type'])}): " + ", ".join(facts)


def describe_model(model):
    facts = [f"{model['size_gb']:.2f} GB", f"at most {max(model['loaded']):.2f} GB in VRAM"]
    if "ram" in model:
        facts.append(f"at most {max(model['ram']):.2f} GB in RAM")
    return f"- {model_name(model)}: " + ", ".join(facts)


def times_loaded(model):
    loaded = [value > 0 for value in model["loaded"]]
    return sum(now and not before for before, now in zip([False] + loaded, loaded))


def observations(run):
    samples = run["samples"]
    found = []
    for node in run["nodes"]:
        during = samples_during(run, node)
        if node.get("disk_read_gb") and node["disk_read_gb"] >= 0.5:
            found.append(f"{node['disk_read_gb']:.1f} GB were read from disk during #{node['id']} {one_line(node['title'])}, by any program. A repeated run usually finds the files in RAM.")
        if len(during) < 2 or node["duration"] < max(run["duration"] * LONG_NODE_SHARE, LONG_NODE_SECONDS):
            continue
        name = f"#{node['id']} {one_line(node['title'])}"
        gpu = average(samples["gpu"][i] for i in during)
        if gpu is not None and gpu < 50:
            found.append(f"The GPU was only {gpu:.0f}% busy during {name}, so it waited for the CPU, the disk or model loading.")
        for model in run.get("models", []):
            # The model of the node before can still be on its way out, so only the end of the node counts
            loaded = model["loaded"][during[-1]]
            if 0 < loaded < model["size_gb"] * 0.9:
                found.append(f"Only {loaded:.2f} of {model['size_gb']:.2f} GB of {model_name(model)} were in VRAM at the end of {name}. If the node uses this model, the rest crosses PCIe every time it is needed.")
    for model in run.get("models", []):
        if times_loaded(model) > 1:
            found.append(f"{model_name(model)} was moved to VRAM {times_loaded(model)} times. Running the nodes that use it one after another can avoid that.")
    vram = highest(samples["vram_used"])
    if vram is not None and run["vram_total_gb"] and vram >= run["vram_total_gb"] * 0.95:
        found.append("The VRAM was almost full at its peak.")
    if samples.get("vram_process") and vram is not None:
        others = highest(used - own for used, own in zip(samples["vram_used"], samples["vram_process"]) if used is not None and own is not None)
        if others is not None and others >= 2:
            found.append(f"Other programs used up to {others:.1f} GB of VRAM.")
    return found


def describe_run(run, previous=None):
    """previous is the summary of the last successful run of the same workflow"""
    samples = run["samples"]
    vram, ram = highest(samples["vram_used"]), highest(samples["ram"])
    system = [run.get("gpu_name"), run.get("comfyui_version") and f"ComfyUI {run['comfyui_version']}", "dynamic VRAM on" if run.get("dynamic_vram") else "dynamic VRAM off" if "dynamic_vram" in run else None]
    lines = [
        "# ComfyUI performance report",
        f"Run {run['id']}, status {run['status']}, prompt_id {run['prompt_id']}",
        ", ".join(part for part in system if part),
        f"Total time: {run['duration']:.2f} s, {len(run['nodes'])} of {run['node_total']} nodes ran, the others came from the cache or were not reached",
    ]
    if previous is not None:
        lines.append(f"Previous successful run of this workflow: {previous['duration']:.2f} s, {previous['nodes_executed']} nodes ran")
    if vram is not None:
        lines.append(f"Peak VRAM: {vram:.2f} of {run['vram_total_gb']:.1f} GB, all programs")
    if ram is not None:
        lines.append(f"Peak RAM: {ram:.2f} of {run['ram_total_gb']:.1f} GB, ComfyUI only")
    slowest = sorted(run["nodes"], key=lambda node: node["duration"], reverse=True)[:TOP_NODES]
    lines += ["", "## Slowest nodes"] + [describe_node(run, node) for node in slowest]
    if run.get("models"):
        lines += ["", "## Models"] + [describe_model(model) for model in run["models"]]
    found = observations(run)
    if found:
        lines += ["", "## Observations"] + [f"- {text}" for text in found]
    lines += ["", "Memory and load are sampled every 0.5 s or slower, so short peaks can be missing. Load, PCIe and disk cover the whole computer, including other workflows running at the same time."]
    return "\n".join(line for line in lines if line is not None) + "\n"
