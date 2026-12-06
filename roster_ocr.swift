import Foundation
import Vision
import ImageIO

let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let image = CGImageSourceCreateWithURL(url as CFURL, nil),
      let properties = CGImageSourceCopyPropertiesAtIndex(image, 0, nil) as? [String: Any],
      let width = properties[kCGImagePropertyPixelWidth as String] as? Int,
      let height = properties[kCGImagePropertyPixelHeight as String] as? Int,
      width > 0, height > 0, width <= 12000, height <= 12000, width * height <= 50_000_000 else {
    exit(2)
}
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesCPUOnly = true
let supported = try request.supportedRecognitionLanguages()
let preferred = ["cs-CZ", "en-US"].filter { supported.contains($0) }
if !preferred.isEmpty { request.recognitionLanguages = preferred }
try VNImageRequestHandler(url: url).perform([request])
let observations = (request.results ?? []).sorted { $0.boundingBox.midY > $1.boundingBox.midY }
var rows: [[VNRecognizedTextObservation]] = []
for item in observations {
    if let previous = rows.last?.first,
       abs(previous.boundingBox.midY - item.boundingBox.midY) <= max(previous.boundingBox.height, item.boundingBox.height) * 0.53 {
        rows[rows.count - 1].append(item)
    } else {
        rows.append([item])
    }
}
let lines = rows.map { row in
    row.sorted { $0.boundingBox.minX < $1.boundingBox.minX }
        .compactMap { $0.topCandidates(1).first?.string }.joined(separator: "  ")
}
let boxes = observations.compactMap { item -> [String: Any]? in
    guard let text = item.topCandidates(1).first?.string else { return nil }
    return ["text": text, "x": item.boundingBox.midX, "y": item.boundingBox.midY]
}
let output = try JSONSerialization.data(withJSONObject: ["text": lines.joined(separator: "\n"), "boxes": boxes])
FileHandle.standardOutput.write(output)
