import SwiftUI
import UIKit

extension UIColor {
    convenience init(_ hex: Int, alpha: CGFloat = 1) {
        let red = CGFloat((hex >> 16) & 0xFF) / 255
        let green = CGFloat((hex >> 8) & 0xFF) / 255
        let blue = CGFloat(hex & 0xFF) / 255
        self.init(red: red, green: green, blue: blue, alpha: alpha)
    }
}

enum Palette {
    static let blue = UIColor(0x3366CC)
    static let blueFaint = UIColor(0x3366CC, alpha: 0.2)
}
