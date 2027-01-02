"""Build stage: the published models, at fixed versions, as ONNX files. Their licences are in LICENCES.md."""
import shutil
import sys
from pathlib import Path

import torch
from onnxruntime.quantization import QuantType, quantize_dynamic
from huggingface_hub import hf_hub_download
from transformers import RfDetrForObjectDetection, SiglipVisionModel, ViTForImageClassification

FINDER = ("Roboflow/rf-detr-medium", "1b5b672408f86dd38e05dd3cf3f2e0834e545a59")
FINDER_SIDE = 576
SMALL = ("google/siglip2-base-patch16-224", "75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2")
LARGE = ("google/siglip2-so400m-patch14-224", "78e403963a4f6a3640d07803284752326fdf4edf")
AGE = ("dima806/fairface_age_image_detection", "4e02ab8057ea7fd74b1670940995c5dfda3e6ec0")
FACES = ("opencv/face_detection_yunet", "3cc26e7f1014a5ee5d74a42acee58bafc9d0a310")

torch.set_grad_enabled(False)


class Finder(torch.nn.Module):
    """Person boxes only: the other kinds of object never leave the model. Takes colours from 0 to 1, like the picture's."""

    def __init__(self):
        super().__init__()
        self.m = RfDetrForObjectDetection.from_pretrained(FINDER[0], revision=FINDER[1]).eval()
        self.person = next(int(k) for k, v in self.m.config.id2label.items() if v.lower() == "person")
        self.mean, self.std = (torch.tensor(v)[:, None, None] for v in ((0.485, 0.456, 0.406), (0.229, 0.224, 0.225)))
        # The places are fitted to the picture's size in a way ONNX has no form for. The size is always the same, so they are fitted once
        places = next(m for m in self.m.modules() if hasattr(m, "interpolate_pos_encoding"))
        fit, fitted = places.interpolate_pos_encoding, []
        places.interpolate_pos_encoding = lambda *a: fitted.append(fit(*a)) or fitted[-1]
        self(torch.zeros(1, 3, FINDER_SIDE, FINDER_SIDE))
        places.interpolate_pos_encoding = lambda *_: fitted[0]

    def forward(self, x):
        o = self.m(pixel_values=(x - self.mean) / self.std)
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


class Age(torch.nn.Module):
    """A face's age: 0-2, 3-9, then by tens."""

    def __init__(self):
        super().__init__()
        self.m = ViTForImageClassification.from_pretrained(AGE[0], revision=AGE[1], attn_implementation="eager").eval()

    def forward(self, x):
        return self.m(pixel_values=x).logits


def main(out: Path):
    out.mkdir(parents=True, exist_ok=True)
    torch.onnx.export(Finder(), (torch.zeros(1, 3, FINDER_SIDE, FINDER_SIDE),), str(out / "finder.onnx"), input_names=["x"], output_names=["score", "box"], opset_version=17, dynamo=False)
    for name, model in (("small", SMALL), ("large", LARGE)):
        f = str(out / f"{name}.onnx")
        torch.onnx.export(Look(model), (torch.zeros(2, 3, 224, 224),), f, input_names=["x"], output_names=["e"], dynamic_axes={"x": {0: "n"}, "e": {0: "n"}}, opset_version=17, dynamo=False)
        # The reduced form is only timed (measure.py), to know what it would save
        quantize_dynamic(f, str(out / f"{name}_int8.onnx"), weight_type=QuantType.QUInt8, op_types_to_quantize=["MatMul"])
    torch.onnx.export(Age(), (torch.zeros(2, 3, 224, 224),), str(out / "age.onnx"), input_names=["x"], output_names=["e"], dynamic_axes={"x": {0: "n"}, "e": {0: "n"}}, opset_version=17, dynamo=False)
    shutil.copy(hf_hub_download(FACES[0], "face_detection_yunet_2023mar.onnx", revision=FACES[1]), out / "faces.onnx")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
