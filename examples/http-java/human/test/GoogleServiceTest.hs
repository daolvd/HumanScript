test GoogleService {
    fetchReturnsBody {
        Dùng fake HttpService trả về "ok" cho https://google.com.
        Gọi connect trên GoogleService đã nhận fake.
        Kiểm tra kết quả bằng "ok".
    }
}
