"""Build stage: the published models, at fixed versions, as ONNX files. All three are Apache-2.0."""
import sys
from pathlib import Path

import torch
from onnxruntime.quantization import QuantType, quantize_dynamic
from transformers import DFineForObjectDetection, SiglipVisionModel

FINDER = ("ustc-community/dfine-medium-obj365", "f0fa3695138f3886d0da3f8dd17697e2ee8fc00f")
SMALL = ("google/siglip2-base-patch16-224", "75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2")
LARGE = ("google/siglip2-so400m-patch14-224", "78e403963a4f6a3640d07803284752326fdf4edf")

torch.set_grad_enabled(False)


class Finder(torch.nn.Module):
    """Person boxes only: the other kinds of object never leave the model."""

    def __init__(self):
        super().__init__()
        self.m = DFineForObjectDetection.from_pretrained(FINDER[0], revision=FINDER[1]).eval()
        self.person = next(int(k) for k, v in self.m.config.id2label.items() if v.lower() == "person")

    def forward(self, x):
        o = self.m(pixel_values=x)
        return o.logits[:, :, self.person].sigmoid(), o.pred_boxes


class Look(torch.nn.Module):
    """One person's picture as a vector of length 1."""

    def __init__(self, model):
        super().__init__()
        m = SiglipVisionModel.from_pretrained(model[0], revision=model[1], dtype=torch.float32, attn_implementation="eager")
        self.v = getattr(m, "vision_model", m).eval()

    def forward(self, x):
        e = self.v(pixel_values=x).pooler_output
        return e / e.norm(dim=-1, keepdim=True)


def main(out: Path):
    out.mkdir(parents=True, exist_ok=True)
    torch.onnx.export(Finder(), (torch.zeros(1, 3, 640, 640),), str(out / "finder.onnx"), input_names=["x"], output_names=["score", "box"], opset_version=17, dynamo=False)
    for name, model in (("small", SMALL), ("large", LARGE)):
        f = str(out / f"{name}.onnx")
        torch.onnx.export(Look(model), (torch.zeros(2, 3, 224, 224),), f, input_names=["x"], output_names=["e"], dynamic_axes={"x": {0: "n"}, "e": {0: "n"}}, opset_version=17, dynamo=False)
        # The reduced form is only timed (measure.py), to know what it would save
        quantize_dynamic(f, str(out / f"{name}_int8.onnx"), weight_type=QuantType.QUInt8, op_types_to_quantize=["MatMul"])


if __name__ == "__main__":
    main(Path(sys.argv[1]))
