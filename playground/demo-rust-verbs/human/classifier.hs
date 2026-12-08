/** Tính điểm nhận diện động từ từ các trọng số đã học. */
class classifier {
    f64 score(features, weights) {
        f64 total = 0.0;
        Các chỉ số trong features luôn hợp lệ.
        Duyệt features theo thứ tự và cộng trọng số tương ứng vào total.
        Nếu một chỉ số lặp lại, vẫn cộng trọng số ở mỗi lần gặp.
        return total;
    }
}
