import SwiftUI

enum TextStyle {
    case title
    case body

    var font: Font {
        switch self {
        case .title:
            return .system(size: 28, weight: .bold)
        case .body:
            return .system(size: 17)
        }
    }
}
